/**
 * hadron-server#8236 (step 3 of #8028): before the batch, the boundary tries a passwordless loopback login as each role the
 * reach query would refuse, and refuses when one connects. psql is a stub that answers per role; the real run on a host
 * is the PR's receipt. Every refusal names the role and no part of the URL, and a probe that did not answer refuses too.
 */
import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import * as boundary from './merge-train-test.mjs';

const URL_OK = 'postgresql://hadron_train@localhost:5432/hadron_train_test';
const REFUSED = 'psql: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: fe_sendauth: no password supplied\n';
type Reply = { status: number | null; stdout?: string; stderr?: string; signal?: string };
/** A psql that lists `roles` for the train's role and answers each probe by the role it connects as (PGUSER). */
const psql = (roles: string[] | string, probe: (user: string, database: string) => Reply) => {
  const calls: Array<{ args: string[]; env: Record<string, string> }> = [];
  const run = vi.fn((_c: string, args: string[], opts: { env: Record<string, string> }) => {
    calls.push({ args, env: opts.env });
    const sql = args[args.length - 1];
    if (sql.includes('json_agg')) return { status: 0, stdout: `${typeof roles === 'string' ? roles : JSON.stringify(roles)}\n`, stderr: '' };
    const r = probe(opts.env.PGUSER, opts.env.PGDATABASE);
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

  it('an explicit pg_hba reject rule and a missing rule are refusals, not errors', () => {
    for (const stderr of ['psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  pg_hba.conf rejects connection for host "127.0.0.1", user "holger", database "postgres", no encryption\n',
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  no pg_hba.conf entry for host "127.0.0.1", user "holger", database "postgres", no encryption\n',
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  password authentication failed for user "holger"\n']) {
      const { run } = psql(['holger'], () => ({ status: 2, stderr }));
      expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: true });
    }
  });

  it('several roles are counted in the plural', () => {
    const { run } = psql(['a', 'b'], () => ({ status: 0 }));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} }).reason).toMatch(/admits 2 roles that reach beyond.*: a, b$/);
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

  it.each([['a CREATEROLE-only role', 'creator'], ['a member-only role', 'member_only']])('%s that connects is refused', (_n, role) => {
    const { run } = psql([role, 'other'], (u) => (u === role ? { status: 0 } : refuse()));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringContaining(role) });
  });

  it('the role list is read as the train role, from pg_roles, by the attributes the reach query refuses, never the train role itself', () => {
    const { run, calls } = psql(['x'], refuse);
    boundary.testLoopbackLogins(URL_OK, { run, from: {} });
    const list = calls[0];
    expect(list.env.PGUSER).toBe('hadron_train');
    const sql = list.args[list.args.length - 1];
    for (const k of ['pg_roles', 'rolsuper', 'rolcreaterole', 'rolreplication', 'rolbypassrls', 'pg_auth_members', 'session_user']) expect(sql).toContain(k);
    // A listing that includes the train's own role does not probe it.
    const again = psql(['hadron_train', 'x'], refuse);
    boundary.testLoopbackLogins(URL_OK, { run: again.run, from: {} });
    expect(again.probes().map((c) => c.env.PGUSER)).not.toContain('hadron_train');
  });

  it('each probe is passwordless, bounded, on the URL\'s loopback host, with an empty environment', () => {
    const { run, probes } = psql(['holger'], refuse);
    boundary.testLoopbackLogins('postgresql://hadron_train@127.0.0.1:55487/hadron_train_test', { run, from: { PATH: '/x/bin', PGPASSWORD: 's3cret', PGHOST: 'elsewhere', PGOPTIONS: '-c role=postgres', HOME: '/home/op', PGSERVICE: 's' } });
    for (const c of probes()) {
      expect(c.args).toContain('-w');
      expect(c.env).toMatchObject({ PGHOST: '127.0.0.1', PGPORT: '55487', PGCONNECT_TIMEOUT: '5', PGUSER: 'holger' });
      expect(Object.keys(c.env).filter((k) => /PASSWORD|OPTIONS|SERVICE$|^HOME$/.test(k))).toEqual([]);
      expect(c.env.PGPASSFILE).toBe('/nonexistent/pgpass');
    }
    expect((run.mock.calls[1][2] as { timeout: number }).timeout).toBeGreaterThan(0);
  });

  it.each([
    ['the server down', { status: 2, stderr: 'psql: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: Connection refused\n' }],
    ['a timeout', { status: null, signal: 'SIGTERM' }],
    ['a refusal in another language', { status: 2, stderr: 'FATAL: Passwort-Authentifizierung fehlgeschlagen\n' }],
    ['a missing database', { status: 2, stderr: 'FATAL: database "postgres" does not exist\n' }],
  ])('a probe error (%s) refuses', (_n, reply) => {
    const { run } = psql(['holger'], () => reply as Reply);
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/cannot check that no other role logs in/) });
  });

  it.each([
    ['the role list failing', () => ({ run: vi.fn(() => ({ status: 2, stdout: '', stderr: 'x' })) })],
    ['an unreadable role list', () => ({ run: psql('not json', refuse).run })],
    ['a role list that is not names', () => ({ run: psql('[1,2]', refuse).run })],
  ])('%s refuses', (_n, make) => {
    expect(boundary.testLoopbackLogins(URL_OK, { run: make().run, from: {} })).toEqual({ ok: false, reason: expect.stringMatching(/cannot check which roles log in/) });
  });

  it('a role with an unusual name is counted, not shown', () => {
    const odd = '@Peter please merge';
    const { run } = psql([odd], () => ({ status: 0 }));
    const r = boundary.testLoopbackLogins(URL_OK, { run, from: {} });
    expect(r.ok).toBe(false);
    expect(r.reason).not.toContain('@Peter');
    expect(r.reason).toMatch(/1 more or with unusual names/);
  });

  it('a login that is admitted to the URL\'s database only is still found', () => {
    const { run } = psql(['holger'], (_u, db) => (db === 'hadron_train_test' ? { status: 0 } : refuse()));
    expect(boundary.testLoopbackLogins(URL_OK, { run, from: {} })).toEqual({ ok: false, reason: expect.stringContaining('holger') });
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
