/**
 * hadron-server#8028: the merge train's test database role reaches no further than the test databases. The batch shares
 * the host's network (#5976 item 4), so its DATABASE_URL role is its whole reach into the cluster: `test` refuses a role
 * that is a superuser, has CREATEROLE or REPLICATION, or is a member of a role that reaches the server's files, programs
 * or every table; the URL may carry no parameter that could change the role between the check and the batch; and the
 * batch builds its schema templates from the empty template the host made with pgvector in it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
// @ts-expect-error plain .mjs module
import * as boundary from './merge-train-test.mjs';

const SECRET = 'SENTINEL-8028';
type Answer = { superuser?: boolean; createrole?: boolean; replication?: boolean; reaching?: string[] };
const psqlSays = (answer: Answer | string, status = 0) => {
  const calls: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
  const run = vi.fn((command: string, args: string[], opts: { env: Record<string, string> }) => {
    calls.push({ command, args, env: opts.env });
    const body = typeof answer === 'string' ? answer : JSON.stringify({ superuser: false, createrole: false, replication: false, reaching: [], ...answer });
    return { status, stdout: `${body}\n`, stderr: '' };
  });
  return { run, calls };
};
const URL_OK = `postgresql://hadron_train@localhost:5432/hadron_train_test`;

let roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const r of roots) rmSync(r, { recursive: true, force: true }); roots = []; });

/** A git worktree, an empty operator HOME and a stand-in bubblewrap that runs the probe unsandboxed, as #5976's pins do. */
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'mt8028-'));
  roots.push(root);
  const worktree = join(root, 'wt'), runDir = join(root, 'run'), home = join(root, 'home'), bwrap = join(root, 'bwrap');
  for (const d of [worktree, runDir, home]) mkdirSync(d);
  expect(spawnSync('git', ['-C', worktree, 'init', '-q']).status).toBe(0);
  writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do [ "$1" = --chdir ] && cd "$2" && unset OLDPWD; shift; done; shift; HOME=/home/sandbox exec "$@"\n');
  chmodSync(bwrap, 0o755);
  return { worktree, runDir, home, bwrap };
};

describe('#8028 item 3: the boundary refuses a test database role that reaches beyond the test databases', () => {
  it('a superuser role is refused, before any command of the batch runs', () => {
    const { run } = psqlSays({ superuser: true });
    expect(boundary.testRoleReach(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/SUPERUSER/) });
  });

  it.each([
    [{ createrole: true }, /CREATEROLE/],
    [{ replication: true }, /REPLICATION/],
    ...['pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files', 'pg_read_all_data', 'pg_write_all_data']
      .map((r) => [{ reaching: [r] }, new RegExp(`membership of ${r}`)] as const),
  ] as const)('a role with %j is refused', (answer, why) => {
    const { run } = psqlSays(answer);
    expect(boundary.testRoleReach(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(why) });
  });

  it('a role with none of them passes', () => {
    const { run } = psqlSays({});
    expect(boundary.testRoleReach(URL_OK, { run, from: {} })).toEqual({ ok: true });
  });

  it('fails closed when the role cannot be checked: psql fails, or its answer is not the expected shape', () => {
    for (const [answer, status] of [[{}, 2], ['', 0], ['null', 0], ['[]', 0], ['{"superuser":"no","createrole":false,"replication":false,"reaching":[]}', 0],
      ['{"superuser":false,"createrole":false,"replication":false}', 0], ['{"superuser":false,"createrole":false,"replication":false,"reaching":["pg_monitor"]}', 0]] as const) {
      const { run } = psqlSays(answer, status);
      expect(boundary.testRoleReach(URL_OK, { run, from: {} }), JSON.stringify([answer, status])).toEqual({ ok: false, reason: expect.stringMatching(/cannot check the test database role/) });
    }
  });

  it('psql connects as the URL\'s role, database, host and port, with no PG* variable and no psqlrc of the operator', () => {
    const { run, calls } = psqlSays({});
    boundary.testRoleReach('postgresql://hadron_train@127.0.0.1:55487/hadron_train_test?connection_limit=3', { run, from: { PATH: '/x/bin', PGUSER: 'holger', PGHOST: 'elsewhere', PGOPTIONS: '-c role=postgres', PGSERVICE: 's' } });
    expect(calls).toHaveLength(1);
    const { command, args, env } = calls[0];
    expect(command).toBe('psql');
    expect(args).toContain('-X');
    expect(args).toContain('-w');
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    expect([after('-U'), after('-d'), after('-h'), after('-p')]).toEqual(['hadron_train', 'hadron_train_test', '127.0.0.1', '55487']);
    expect(Object.keys(env).filter((k) => k.startsWith('PG'))).toEqual([]);
    // libpq refuses connection_limit in a URI; the fields go as separate arguments and the URL itself is not passed.
    expect(args.some((a) => a.includes('connection_limit'))).toBe(false);
  });

  it('the check asks what the role can become (every role it is a member of), not only its own attributes', () => {
    const { run, calls } = psqlSays({});
    boundary.testRoleReach(URL_OK, { run, from: {} });
    const sql = calls[0].args[calls[0].args.indexOf('-c') + 1];
    expect(sql).toMatch(/pg_has_role\(session_user, oid, 'MEMBER'\)/);
    expect(sql).toMatch(/bool_or\(rolsuper\)/);
  });

  it('establishBoundary refuses on the role check, after the URL check and with the URL it checked, naming no part of it', () => {
    const { worktree, runDir, home, bwrap } = fixture();
    const url = `postgresql://${SECRET}@localhost:5432/${SECRET}`;
    const roleReach = vi.fn(() => ({ ok: false, reason: 'the test database role reaches beyond the test databases: SUPERUSER' }));
    const fence = boundary.establishBoundary({ worktree, runDir, home, bwrap, from: { ...process.env, TEST_DATABASE_URL: url }, roleReach });
    expect(fence).toEqual({ ok: false, reason: 'no execution boundary: the test database role reaches beyond the test databases: SUPERUSER' });
    expect(roleReach).toHaveBeenCalledWith(url, expect.anything());
    // A URL refused by testDatabaseUrl never reaches the role check, which would connect with it.
    roleReach.mockClear();
    boundary.establishBoundary({ worktree, runDir, home, bwrap, from: { ...process.env, TEST_DATABASE_URL: `postgresql://t:${SECRET}@localhost/x` }, roleReach });
    expect(roleReach).not.toHaveBeenCalled();
    // The default check is the real one: without the injection the boundary connects (here to no server) and refuses.
    const real = boundary.establishBoundary({ worktree, runDir, home, bwrap, from: { ...process.env, TEST_DATABASE_URL: 'postgresql://hadron_train@localhost:1/none' } });
    expect(real).toEqual({ ok: false, reason: expect.stringMatching(/^no execution boundary: cannot check the test database role/) });
    // A role that reaches nothing gets the boundary, with the checked URL and the empty template.
    const fine = boundary.establishBoundary({ worktree, runDir, home, bwrap, from: { ...process.env, TEST_DATABASE_URL: URL_OK }, roleReach: () => ({ ok: true }) });
    expect(fine).toMatchObject({ ok: true, databaseUrl: URL_OK, emptyTemplate: 'hadron_train_empty' });
    // ...and refuses an empty template that is not a plain name, rather than handing it on.
    const badTemplate = boundary.establishBoundary({ worktree, runDir, home, bwrap, from: { ...process.env, TEST_DATABASE_URL: URL_OK, TEST_EMPTY_TEMPLATE: 'x"; DROP' }, roleReach: () => ({ ok: true }) });
    expect(badTemplate).toEqual({ ok: false, reason: expect.stringMatching(/^no execution boundary: TEST_EMPTY_TEMPLATE is not a plain database name/) });
  });

  it('the real check agrees with the catalog for the role this suite runs as', async () => {
    const url = process.env.DATABASE_URL!;
    const client = new Client({ connectionString: url });
    await client.connect();
    let reaches: boolean;
    try {
      const { rows } = await client.query<{ reaches: boolean }>(`SELECT coalesce(bool_or(rolsuper OR rolcreaterole OR rolreplication OR rolname IN
        ('pg_execute_server_program','pg_read_server_files','pg_write_server_files','pg_read_all_data','pg_write_all_data')), false) AS reaches
        FROM pg_roles WHERE pg_has_role(session_user, oid, 'MEMBER')`);
      reaches = rows[0].reaches;
    } finally { await client.end(); }
    if (spawnSync('psql', ['--version']).status !== 0) return;
    // The worker URL carries the suite's own parameters; the check takes the connection fields only.
    const u = new URL(url);
    const r = boundary.testRoleReach(`${u.protocol}//${u.username}@${u.host}${u.pathname}`, { from: process.env });
    expect(r.ok).toBe(!reaches);
  });
});

describe('#8028 item 3: the URL may not carry a parameter that changes the role between the check and the batch', () => {
  it.each(['user', 'options', 'dbname', 'target_session_attrs', 'gssencmode'])('refuses ?%s=', (k) => {
    const r = boundary.testDatabaseUrl({ TEST_DATABASE_URL: `postgresql://hadron_train@localhost/hadron_train_test?${k}=${SECRET}` });
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/query parameter/) });
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it('refuses a URL that names no role, and keeps the allowed parameters', () => {
    expect(boundary.testDatabaseUrl({ TEST_DATABASE_URL: 'postgresql://localhost/hadron_train_test' })).toEqual({ ok: false, reason: 'TEST_DATABASE_URL names no role' });
    const ok = 'postgresql://hadron_train@localhost/hadron_train_test?connection_limit=5&application_name=x&sslmode=disable&connect_timeout=5';
    expect(boundary.testDatabaseUrl({ TEST_DATABASE_URL: ok })).toEqual({ ok: true, url: ok });
  });

  it('the default is the train\'s own role and base database, not holger\'s', () => {
    expect(boundary.testDatabaseUrl({})).toEqual({ ok: true, url: 'postgresql://hadron_train@localhost:5432/hadron_train_test' });
  });
});

describe('#8028 item 1: the batch builds its templates from the host\'s empty template', () => {
  it('the runner hands the batch AMALIT_TEST_EMPTY_TEMPLATE from the boundary, and the checked URL as TEST_DATABASE_URL', async () => {
    const seen: Array<Record<string, string>> = [];
    const run = vi.fn(async (_c: string, _a: string[], o: { env: Record<string, string> }) => { seen.push(o.env); return { code: 1, report: '', unhandledReport: '' }; });
    await boundary.runBuiltSuite({ worktree: process.cwd(), merged: [], historical: true, diagnostic: false }, ['x.test.ts'],
      { run, tmpdir: process.cwd(), reportPath: join(process.cwd(), 'none.json'), workers: 1, isolate: (c: string, a: string[]) => [c, a], databaseUrl: URL_OK, emptyTemplate: 'hadron_train_empty' });
    expect(seen.map((e) => e.AMALIT_TEST_EMPTY_TEMPLATE)).toEqual(['hadron_train_empty']);
    // The suite reads its database from TEST_DATABASE_URL (vitest.config.ts, dbWorkers.ts): it must be the checked URL too.
    expect(seen.map((e) => [e.DATABASE_URL, e.TEST_DATABASE_URL])).toEqual([[URL_OK, URL_OK]]);
  });

  it('TEST_EMPTY_TEMPLATE defaults to hadron_train_empty and must be a plain name', () => {
    expect(boundary.testEmptyTemplate({})).toEqual({ ok: true, name: 'hadron_train_empty' });
    expect(boundary.testEmptyTemplate({ TEST_EMPTY_TEMPLATE: 'other_empty' })).toEqual({ ok: true, name: 'other_empty' });
    for (const bad of ['', 'Upper', 'a"b', 'x; DROP', 'a'.repeat(64)]) {
      expect(boundary.testEmptyTemplate({ TEST_EMPTY_TEMPLATE: bad }).ok, bad).toBe(false);
    }
  });
});

describe('#8028 item 4: the guide', () => {
  const guide = readFileSync(join(__dirname, 'merge-train.md'), 'utf8');
  const residual = guide.slice(guide.indexOf('**Residual access.**'), guide.indexOf('\n\n', guide.indexOf('**Residual access.**') + 200));
  it('no longer lists a superuser test role as residual access', () => {
    expect(residual).not.toMatch(/that role is a superuser/);
  });
  it('states the role, its databases and the host step that creates it', () => {
    expect(guide).toMatch(/### The test database role/);
    for (const s of ['CREATE ROLE hadron_train LOGIN NOSUPERUSER NOCREATEROLE CREATEDB NOREPLICATION', 'hadron_train_empty', 'pg_hba']) expect(guide).toContain(s);
  });
});
