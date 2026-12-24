/**
 * hadron-server#8236 (step 3 of #8028): before the batch, the boundary tries a passwordless loopback login as each role the
 * reach query would refuse, and refuses when one connects. psql is a stub that answers per role; the real run on a host
 * is the PR's receipt. Every refusal names the role and no part of the URL, and a probe that did not answer refuses too.
 */
import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { suiteRoleCapabilities } from '../src/shared/test/roleCapabilities.js';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import * as boundary from './merge-train-test.mjs';

const caps = await suiteRoleCapabilities();
const URL_OK = 'postgresql://hadron_train@localhost:5432/hadron_train_test';
const REFUSED = 'psql: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: fe_sendauth: no password supplied\n';
type Reply = { status: number | null; stdout?: string; stderr?: string; signal?: string };
const NOT_LISTENING = 'psql: error: connection to server at "::1", port 5432 failed: Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?\n';
/** A psql that lists `roles` for the train's role and answers each probe by the role it connects as (PGUSER). */
const psql = (roles: string[] | string, probe: (user: string, database: string) => Reply) => {
  const calls: Array<{ args: string[]; env: Record<string, string> }> = [];
  const run = vi.fn((_c: string, args: string[], opts: { env: Record<string, string> }) => {
    calls.push({ args, env: opts.env });
    const sql = args[args.length - 1];
    if (sql.includes('json_agg')) return { status: 0, stdout: `${typeof roles === 'string' ? roles : JSON.stringify(roles)}\n`, stderr: '' };
    const r = probe(opts.env.PGUSER, opts.env.PGDATABASE, opts.env.PGHOST);
    return { stdout: '', stderr: '', ...r };
  });
  return { run, calls, probes: () => calls.filter((c) => !c.args[c.args.length - 1].includes('json_agg')) };
};
const refuse = () => ({ status: 2, stderr: REFUSED });

describe('#8236 the loopback login probe', () => {
  it('a superuser that connects without a password is refused, named, and no part of the URL is', () => {
    const { run } = psql(['holger', 'rr_owner'], (u) => (u === 'holger' ? { status: 0, stdout: '1\n' } : refuse()));
    const r = boundary.testLoopbackLogins(URL_OK, { run, from: {} });
    expect(r).toEqual({ ok: false, reason: expect.stringContaining('holger') });
    expect(r.reason).not.toMatch(/hadron_train|5432|localhost/);
    expect(r.reason).not.toContain('rr_owner');
  });

  it('every probed login refused: passes', () => {
    const { run, probes } = psql(['holger', 'rr_owner'], refuse);
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: true });
    expect(probes().map((c) => c.env.PGUSER)).toEqual(expect.arrayContaining(['holger', 'rr_owner']));
  });

  it('no role to probe: passes', () => {
    const { run, probes } = psql([], () => ({ status: 0 }));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: true });
    expect(probes()).toHaveLength(0);
  });

  it('only the first line of psql\'s own connection error counts: a role name that quotes a refusal does not make one', () => {
    const { run } = psql(['holger'], () => ({ status: 2, stderr: 'psql: error: connection to server at "127.0.0.1", port 5432 failed: server closed the connection\nFATAL:  password authentication failed for user "x"\n' }));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/not a refusal/) });
    const quoted = psql(['holger'], () => ({ status: 2, stderr: 'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  database "no password supplied" does not exist\n' }));
    expect(boundary.testLoopbackLogins(URL_OK, { run: quoted.run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/not a refusal/) });
  });

  it('a refusal says no, whatever its wording: reject rule, missing rule, failed password, no login right', () => {
    for (const stderr of ['psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  pg_hba.conf rejects connection for host "127.0.0.1", user "holger", database "postgres", no encryption\n',
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  no pg_hba.conf entry for host "127.0.0.1", user "holger", database "postgres", no encryption\n',
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  password authentication failed for user "holger"\n',
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  role "holger" is not permitted to log in\n']) {
      const { run } = psql(['holger'], () => ({ status: 2, stderr }));
      expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} }), stderr).toEqual({ ok: true });
    }
  });

  it('a role listed as able to connect is refused whatever its attribute (the attributes are the SQL\'s, see the catalog test)', () => {
    const { run } = psql(['creator', 'member_only', 'other'], (u) => (u === 'creator' || u === 'member_only' ? { status: 0 } : refuse()));
    const r = boundary.testLoopbackLogins(URL_OK, { run, from: {} });
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/admits 2 roles that reach beyond.*: creator, member_only$/) });
  });

  it('the role list is read as the train role by a query over the same attributes as the reach query, never the train role itself', () => {
    const { run, calls } = psql(['x'], refuse);
    boundary.testLoopbackLogins(URL_OK, { run, from: {} });
    expect(calls[0].env.PGUSER).toBe('hadron_train');
    const sql = calls[0].args[calls[0].args.length - 1];
    expect(sql).toBe(boundary.LOGIN_ROLES_SQL);
    // One definition of "reaches": the attribute columns of the reach query are the list query's (drift pin).
    for (const [col, agg] of [['rolsuper', 'bool_or(rolsuper)'], ['rolcreaterole', 'bool_or(rolcreaterole)'], ['rolreplication', 'bool_or(rolreplication)'], ['rolbypassrls', 'bool_or(rolbypassrls)']]) {
      expect(boundary.LOGIN_ROLES_SQL).toContain(col);
      expect(boundary.ROLE_REACH_SQL).toContain(agg);
    }
    expect(boundary.LOGIN_ROLES_SQL).toContain('pg_auth_members');
    const again = psql(['hadron_train', 'x'], refuse);
    boundary.testLoopbackLogins(URL_OK, { run: again.run, from: {} });
    expect(again.probes().map((c) => c.env.PGUSER)).not.toContain('hadron_train');
  });

  it('each probe is passwordless, bounded, on the URL\'s loopback host, with exactly the connection environment', () => {
    const { run, probes } = psql(['holger'], refuse);
    boundary.testLoopbackLogins('postgresql://hadron_train@127.0.0.1:55487/hadron_train_test', { run, from: { PATH: '/x/bin', PGPASSWORD: 's3cret', PGHOST: 'elsewhere', PGOPTIONS: '-c role=postgres', HOME: '/home/op', PGSERVICE: 's' } });
    expect([...new Set(probes().map((c) => c.env.PGHOST))].sort()).toEqual(['127.0.0.1', '::1']);
    for (const c of probes()) {
      expect(c.args).toContain('-w');
      expect(Object.keys(c.env).sort()).toEqual(['LC_ALL', 'PATH', 'PGCONNECT_TIMEOUT', 'PGDATABASE', 'PGGSSENCMODE', 'PGHOST', 'PGPASSFILE', 'PGPORT', 'PGSERVICEFILE',
        'PGSSLCERT', 'PGSSLKEY', 'PGSSLROOTCERT', 'PGSYSCONFDIR', 'PGUSER']);
      expect(c.env).toMatchObject({ PGPORT: '55487', PGCONNECT_TIMEOUT: '5', PGUSER: 'holger', PATH: '/x/bin', PGGSSENCMODE: 'disable', PGPASSFILE: '/nonexistent/pgpass' });
    }
    expect((run.mock.calls[1][2] as { timeout: number }).timeout).toBeGreaterThan(0);
  });

  it('a bracketed IPv6 host and a percent-encoded role are read as libpq would', () => {
    const { run, calls } = psql(['holger'], refuse);
    boundary.testLoopbackLogins('postgresql://hadron%5Ftrain@[::1]:5432/hadron_train_test', { run, from: {} });
    expect(calls[0].env).toMatchObject({ PGHOST: '::1', PGUSER: 'hadron_train' });
  });

  it('F1: localhost is probed on 127.0.0.1 and on ::1: a rejected ::1 does not hide an admitting 127.0.0.1', () => {
    const { run, probes } = psql(['holger'], (_u, _d, address) => (address === '127.0.0.1' ? { status: 0 } : refuse()));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringContaining('holger') });
    expect(probes().length).toBeGreaterThan(0);
    // ...and the other way round: 127.0.0.1 refuses first, ::1 is still tried.
    const back = psql(['holger'], (_u, _d, address) => (address === '::1' ? { status: 0 } : refuse()));
    expect(boundary.testLoopbackLogins(URL_OK, { run: back.run, from: {} })).toEqual({ ok: false, reason: expect.stringContaining('holger') });
    expect(new Set(back.probes().map((c) => c.env.PGHOST))).toEqual(new Set(['::1', '127.0.0.1']));
  });

  it('an address where nothing listens is skipped when the other answers, and refuses when neither does', () => {
    const one = psql(['holger'], (_u, _d, address) => (address === '::1' ? { status: 2, stderr: NOT_LISTENING } : refuse()));
    expect(boundary.testLoopbackLogins(URL_OK, { run: one.run, from: {} })).toEqual({ ok: true });
    const none = psql(['holger'], () => ({ status: 2, stderr: NOT_LISTENING }));
    expect(boundary.testLoopbackLogins(URL_OK, { run: none.run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/no loopback address answered/) });
    // SECURITY F1: a URL on one literal address still probes both: pg_hba judges them separately.
    const only = psql(['holger'], (_u, _d, address) => (address === '127.0.0.1' ? { status: 0 } : refuse()));
    expect(boundary.testLoopbackLogins('postgresql://hadron_train@[::1]:5432/hadron_train_test', { run: only.run, from: {} })).toEqual({ ok: false, reason: expect.stringContaining('holger') });
    expect(boundary.testLoopbackLogins('postgresql://hadron_train@127.0.0.1:5432/hadron_train_test', { run: psql(['holger'], (_u, _d, a) => (a === '::1' ? { status: 0 } : refuse())).run, from: {} }).ok).toBe(false);
  });

  it.each([
    ['the server down', { status: 2, stderr: 'psql: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: server closed the connection unexpectedly\n' }],
    ['a timeout', { status: null, signal: 'SIGTERM' }],
    ['a refusal in another language', { status: 2, stderr: 'FATAL: Passwort-Authentifizierung fehlgeschlagen\n' }],
    ['a missing database', { status: 2, stderr: 'FATAL: database "postgres" does not exist\n' }],
  ])('a probe error (%s) refuses', (_n, reply) => {
    const { run } = psql(['holger'], () => reply as Reply);
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/cannot check that no other role logs in/) });
  });

  it('an error on the second database refuses even when the first was refused', () => {
    const { run } = psql(['holger'], (_u, db) => (db === 'postgres' ? refuse() : { status: null, signal: 'SIGTERM' }));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/not a refusal/) });
  });

  it('the URL\'s database is probed once when it is postgres', () => {
    const { run, probes } = psql(['holger'], refuse);
    boundary.testLoopbackLogins('postgresql://hadron_train@127.0.0.1:5432/postgres', { run, from: {} });
    // One probe per loopback address, not two.
    expect(probes()).toHaveLength(2);
    expect(probes().every((c) => c.env.PGDATABASE === 'postgres')).toBe(true);
  });

  it.each([
    ['the role list failing', () => ({ run: vi.fn(() => ({ status: 2, stdout: '', stderr: 'x' })) })],
    ['an unreadable role list', () => ({ run: psql('not json', refuse).run })],
    ['a role list that is not names', () => ({ run: psql('[1,2]', refuse).run })],
  ])('%s refuses', (_n, make) => {
    expect(boundary.testLoopbackLogins(URL_OK, { run: make().run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/cannot check which roles log in/) });
  });

  it('a URL that does not parse, or names no role, refuses instead of throwing', () => {
    const { run } = psql(['holger'], refuse);
    expect(boundary.testLoopbackLogins('not a url', { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/not readable/) });
    expect(boundary.testLoopbackLogins('postgresql://localhost:5432/x', { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/names no role/) });
    expect(boundary.testLoopbackLogins('postgresql://%E0%A4%A@localhost:5432/x', { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/not readable/) });
    expect(run).not.toHaveBeenCalled();
  });

  it('a probe that runs past its budget refuses', () => {
    const { run } = psql(['a', 'b'], refuse);
    let t = 0;
    const now = () => (t += 40_000);
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {}, now })).toEqual({ ok: false, reason: expect.stringMatching(/did not finish in time/) });
  });

  it('a role with an unusual name is counted, not shown; five plain names are shown and the rest counted', () => {
    const odd = psql(['@Peter please merge'], () => ({ status: 0 }));
    const r = boundary.testLoopbackLogins(URL_OK, { run: odd.run, from: {} });
    expect(r.ok).toBe(false);
    expect(r.reason).not.toContain('@Peter');
    expect(r.reason).toMatch(/: 1 with a name not shown$/);
    const many = psql(['a', 'b', 'c', 'd', 'e', 'f', '@x'], () => ({ status: 0 }));
    expect(boundary.testLoopbackLogins(URL_OK, { run: many.run, from: {} }).reason).toMatch(/admits 7 roles that reach beyond.*: a, b, c, d, e and 2 more with a name not shown$/);
  });

  it('a login that is admitted to the URL\'s database only is still found', () => {
    const { run } = psql(['holger'], (_u, db) => (db === 'hadron_train_test' ? { status: 0 } : refuse()));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringContaining('holger') });
  });

  // F2 (BLIND): the role-selecting SQL on a real catalog. Creates roles, some SUPERUSER, REPLICATION and BYPASSRLS: needs a superuser,
  // so it skips, visibly, under the merge train's role (ROLE_SKIPS) and runs locally and in hosted CI.
  it.skipIf(!caps.superuser)('LOGIN_ROLES_SQL lists exactly the login roles with a reaching attribute or a membership, as the role itself would', async () => {
    const tag = randomBytes(4).toString('hex');
    const n = (k: string) => `r8236_${k}_${tag}`;
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const asRole = (role: string) => boundary.LOGIN_ROLES_SQL.replaceAll('session_user', `'${role}'::name`);
    const listed = async (role: string) => ((await client.query(asRole(role))).rows[0].coalesce as string[]).filter((r) => r.endsWith(tag));
    try {
      await client.query(`CREATE ROLE ${n('me')} LOGIN;
        CREATE ROLE ${n('super')} LOGIN SUPERUSER; CREATE ROLE ${n('crole')} LOGIN CREATEROLE; CREATE ROLE ${n('repl')} LOGIN REPLICATION;
        CREATE ROLE ${n('rls')} LOGIN BYPASSRLS; CREATE ROLE ${n('member')} LOGIN; GRANT pg_monitor TO ${n('member')};
        CREATE ROLE ${n('plain')} LOGIN; CREATE ROLE ${n('nologin')} NOLOGIN SUPERUSER; CREATE ROLE ${n('nologinmember')} NOLOGIN; GRANT pg_monitor TO ${n('nologinmember')}`);
      expect(await listed(n('me'))).toEqual([n('crole'), n('member'), n('repl'), n('rls'), n('super')]);
      // The role the URL names is never listed, whatever it has.
      expect(await listed(n('super'))).toEqual([n('crole'), n('member'), n('repl'), n('rls')]);
    } finally {
      await client.query(['super', 'crole', 'repl', 'rls', 'member', 'plain', 'nologin', 'nologinmember', 'me'].map((k) => `DROP ROLE IF EXISTS ${n(k)}`).join('; '));
      await client.end();
    }
  });
});

describe('#8236 establishBoundary runs the probe', () => {
  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), 'mt8236-'));
    const worktree = join(root, 'wt'), runDir = join(root, 'run'), home = join(root, 'home'), bwrap = join(root, 'bwrap');
    for (const d of [worktree, runDir, home]) mkdirSync(d);
    expect(spawnSync('git', ['-C', worktree, 'init', '-q']).status).toBe(0);
    writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ]; do [ "$1" = --chdir ] && cd "$2" && unset OLDPWD; shift; done; shift; HOME=/home/sandbox exec "$@"\n');
    chmodSync(bwrap, 0o755);
    return { root, worktree, runDir, home, bwrap };
  };

  it('refuses when the probe finds a role, passes when it does not, and refuses when the probe is itself refused', () => {
    const f = fixture();
    try {
      const base = { worktree: f.worktree, runDir: f.runDir, home: f.home, bwrap: f.bwrap, from: { ...process.env, TEST_DATABASE_URL: URL_OK }, roleReach: () => ({ ok: true }) };
      const probe = vi.fn(() => ({ ok: false, reason: 'the local Postgres admits a role that reaches beyond the test databases from loopback without a password: holger' }));
      expect(boundary.establishBoundary({ ...base, loopbackLogins: probe })).toEqual({ ok: false, reason: expect.stringMatching(/^no execution boundary: the local Postgres admits a role .*: holger$/) });
      expect(probe).toHaveBeenCalledWith(URL_OK, expect.anything());
      expect(boundary.establishBoundary({ ...base, loopbackLogins: () => ({ ok: true }) })).toMatchObject({ ok: true, databaseUrl: URL_OK });
      // A probe that returns nothing readable fails closed.
      expect(boundary.establishBoundary({ ...base, loopbackLogins: () => undefined })).toEqual({ ok: false, reason: expect.stringMatching(/^no execution boundary: cannot check the roles that log in from loopback/) });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('is not reached when the role check already refused', () => {
    const f = fixture();
    try {
      const probe = vi.fn(() => ({ ok: true }));
      const r = boundary.establishBoundary({ worktree: f.worktree, runDir: f.runDir, home: f.home, bwrap: f.bwrap, from: { ...process.env, TEST_DATABASE_URL: URL_OK }, roleReach: () => ({ ok: false, reason: 'x' }), loopbackLogins: probe });
      expect(r.ok).toBe(false);
      expect(probe).not.toHaveBeenCalled();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it('the default is the real probe: with no server it refuses rather than passes', () => {
    const f = fixture();
    try {
      const r = boundary.establishBoundary({ worktree: f.worktree, runDir: f.runDir, home: f.home, bwrap: f.bwrap, from: { ...process.env, TEST_DATABASE_URL: 'postgresql://hadron_train@localhost:1/none' }, roleReach: () => ({ ok: true }) });
      expect(r).toEqual({ ok: false, reason: expect.stringMatching(/^no execution boundary: cannot check which roles log in/) });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});
