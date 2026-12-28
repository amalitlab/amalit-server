/**
 * #5446 (the contract step of #5404; hrn:node:hadronmemory.com:specs:cor:acl:140:02, hrn:node:hadronmemory.com:specs:cor:agt:010:01):
 * the retired unsigned-grant doors, their MCP tools and their four tables are gone once the deprecation window ended (hadron-cli
 * v0.63.0 carries hadron-cli#3319).
 *  1. GraphQL: the six doors, the two types and `AutomationApproval.readGrants` are not in the SDL, so a query naming one fails
 *     validation like any unknown field (no DOOR_RETIRED, which no longer exists).
 *  2. MCP: the three `amalit_*_automation_read_grant(s)` tools are not registered, and calling one answers exactly as a name that was
 *     never registered.
 *  3. Database: the four tables and their four trigger functions do not exist, and the Prisma client has no delegate for them.
 *  4. The migration drops them under a 5 s lock timeout and refuses with HDPRF (never a plain failure) when a lock is not granted,
 *     dropping nothing; once the lock is free it applies, and a second run changes nothing.
 *
 * RED on main: every door, tool, table and function is still present.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { Client as PgClient } from 'pg';
import { parse, type ObjectTypeDefinitionNode } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, type TestContext } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { formatGraphQLError } from '../../../core/api/graphql/formatError.js';
import { createMcpServerInstance } from '../../../../composition/mcp/server.js';

const QUERY_DOORS = ['automationReadGrants', 'appMemoryWriteGrants'];
const MUTATION_DOORS = ['setAutomationReadGrant', 'revokeAutomationReadGrant', 'setAppMemoryWriteGrant', 'revokeAppMemoryWriteGrant'];
const TOOLS = ['amalit_set_automation_read_grant', 'amalit_revoke_automation_read_grant', 'amalit_list_automation_read_grants'];
const TABLES = ['app_memory_write_grants', 'app_memory_write_grant_events', 'app_automation_read_grants', 'app_automation_read_grant_events'];
const FUNCTIONS = [
  'hadron_guard_app_memory_write_grant', 'hadron_append_only_app_memory_write_grant_event',
  'hadron_guard_app_automation_read_grant', 'hadron_append_only_app_automation_read_grant_event',
];
const MIGRATION = new URL('../../../../../prisma/migrations/20261129150000_drop_retired_app_grant_tables/migration.sql', import.meta.url);

const objectType = (name: string) => parse(typeDefs).definitions
  .filter((d): d is ObjectTypeDefinitionNode => d.kind === 'ObjectTypeDefinition' || (d.kind as string) === 'ObjectTypeExtension')
  .filter((d) => d.name.value === name);
const fieldsOf = (name: string) => objectType(name).flatMap((d) => (d.fields ?? []).map((f) => f.name.value));

describe('#5446 1. GraphQL: the retired doors and their types are gone', () => {
  it('Query, Mutation and AutomationApproval no longer name them, and neither type is defined', () => {
    const q = fieldsOf('Query');
    const m = fieldsOf('Mutation');
    expect(q.length).toBeGreaterThan(100); // CONTROL: the parse found the real Query type
    for (const f of QUERY_DOORS) expect(q, f).not.toContain(f);
    for (const f of MUTATION_DOORS) expect(m, f).not.toContain(f);
    expect(fieldsOf('AutomationApproval')).toEqual(expect.arrayContaining(['state', 'hash', 'summary', 'depth'])); // CONTROL
    expect(fieldsOf('AutomationApproval')).not.toContain('readGrants');
    expect(objectType('AppMemoryWriteGrant')).toHaveLength(0);
    expect(objectType('AutomationReadGrant')).toHaveLength(0);
    expect(typeDefs).not.toMatch(/DOOR_RETIRED/);
  });

  it('a query naming a removed door fails validation as an unknown field, never DOOR_RETIRED', async () => {
    const api = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    await api.start();
    try {
      const run = async (query: string) => {
        const r = await api.executeOperation({ query }, { contextValue: { db, roles: [] } as unknown as Context });
        return r.body.kind === 'single' ? r.body.singleResult.errors ?? [] : [];
      };
      for (const query of [
        '{ automationReadGrants { id } }',
        '{ appMemoryWriteGrants(appRef: "a") { id } }',
        'mutation { setAppMemoryWriteGrant(appRef: "a", memoryRef: "m", prefix: "p") { id } }',
        'mutation { revokeAutomationReadGrant(id: "x") { id } }',
      ]) {
        const errors = await run(query);
        expect(errors, query).toHaveLength(1);
        expect(errors[0].extensions?.code, query).toBe('GRAPHQL_VALIDATION_FAILED');
        expect(errors[0].message, query).toMatch(/Cannot query field/);
      }
    } finally {
      await api.stop();
    }
  });
});

describe('#5446 2. MCP: the three retired tools are not registered', () => {
  const withClient = async <T>(auth: Record<string, unknown>, fn: (c: Client) => Promise<T>): Promise<T> => {
    const server = createMcpServerInstance(auth as never, () => undefined, { kind: 'multi-app' });
    const client = new Client({ name: 'removal-5446', version: '1' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    try { return await fn(client); } finally { await client.close(); await server.close(); }
  };
  const answer = (c: Client, name: string) => c.callTool({ name, arguments: {} }).then((r) => JSON.stringify(r), (e: unknown) => `threw:${(e as Error).message}`);

  it('tools/list leaves them out, and a call answers as a never-registered name does', async () => {
    await withClient({ userId: 'u-5446', roles: ['READER'], clientId: 'github:u5446' }, async (c) => {
      const names = (await c.listTools()).tools.map((t) => t.name);
      expect(names).toContain('amalit_get_node'); // CONTROL
      for (const t of TOOLS) expect(names, t).not.toContain(t);
      const baseline = (await answer(c, 'hadron_never_registered_5446')).replaceAll('hadron_never_registered_5446', '<name>');
      for (const t of TOOLS) expect((await answer(c, t)).replaceAll(t, '<name>'), t).toBe(baseline);
    });
  });
});

describe('#5446 3. the four tables, their functions and their Prisma delegates are gone', () => {
  it('no table, no trigger function, no client delegate', async () => {
    for (const t of TABLES) {
      const [{ r }] = await db.$queryRawUnsafe<Array<{ r: string | null }>>(`SELECT to_regclass('public.${t}')::text AS r`);
      expect(r, t).toBeNull();
    }
    const fns = await db.$queryRaw<Array<{ proname: string }>>`SELECT proname FROM pg_proc WHERE proname = ANY(${FUNCTIONS}::text[])`;
    expect(fns).toEqual([]);
    const [{ r: control }] = await db.$queryRawUnsafe<Array<{ r: string | null }>>(`SELECT to_regclass('public.grants')::text AS r`);
    expect(control).toBe('grants'); // CONTROL: the signed grants that replace them are there
    for (const d of ['appMemoryWriteGrant', 'appMemoryWriteGrantEvent', 'appAutomationReadGrant', 'appAutomationReadGrantEvent']) {
      expect((db as unknown as Record<string, unknown>)[d], d).toBeUndefined();
    }
  });

  it('no production source names DOOR_RETIRED or the removed doors\' resolver and tool files', () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? (f === 'generated' ? [] : walk(p)) : [p];
    });
    const production = walk('src').map((p) => p.split(sep).join('/'))
      .filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts') && !/^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(p));
    expect(production.length).toBeGreaterThan(500); // CONTROL
    for (const p of production) {
      // Code only: the version log in deploymentInfo.ts keeps its history in comments (its notes, src/composition/mcp/version-notes/*.md, are not .ts).
      const src = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
      expect(src, p).not.toMatch(/\bDOOR_RETIRED\b|resolvers\.retiredGrantDoors|automationReadGrantTools/);
    }
  });
});

describe('#5446 4. the migration: bounded lock wait, HDPRF on a held lock, then applies', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const connect = async () => { const c = new PgClient({ connectionString: process.env.DATABASE_URL }); await c.connect(); return c; };
  /** The four tables as they stood before this migration (empty since #5404), with their four functions. */
  const recreate = async (c: PgClient) => {
    for (const t of TABLES) await c.query(`CREATE TABLE ${t} (id text PRIMARY KEY)`);
    // All four functions, so the absence check below observes every DROP FUNCTION (LOCAL F2: with two, dropping an append-only one went unpinned).
    for (const f of FUNCTIONS) await c.query(`CREATE FUNCTION ${f}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END $$`);
  };
  const present = async (c: PgClient) => (await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM unnest($1::text[]) t WHERE to_regclass('public.' || t) IS NOT NULL`, [TABLES])).rows[0].n;

  it('carries the lock timeout and the HDPRF refusal, and uses no CASCADE', () => {
    expect(sql).toMatch(/set_config\('lock_timeout', '5s', true\)/);
    expect(sql).toMatch(/WHEN lock_not_available OR deadlock_detected THEN[\s\S]*ERRCODE = 'HDPRF'/);
    const code = sql.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
    expect(code).toMatch(/DROP TABLE IF EXISTS/); // CONTROL
    expect(code).not.toMatch(/CASCADE/i);
  });

  it('a held lock is refused with HDPRF within the timeout and drops nothing; free, it drops all four and their functions', async () => {
    const a = await connect();
    const b = await connect();
    try {
      await recreate(a);
      await a.query('BEGIN');
      await a.query('LOCK TABLE app_memory_write_grant_events IN ACCESS SHARE MODE');
      // The session would wait 60 s: only the migration's own 5 s lock timeout makes the refusal come within the bound below.
      await b.query("SET lock_timeout = '60s'");
      const started = Date.now();
      await expect(b.query(sql)).rejects.toMatchObject({ code: 'HDPRF' });
      expect(Date.now() - started).toBeLessThan(15_000);
      await a.query('ROLLBACK');
      expect(await present(b)).toBe(4); // all or nothing: the refusal dropped no table

      await b.query(sql);
      expect(await present(b)).toBe(0);
      const fns = await b.query(`SELECT proname FROM pg_proc WHERE proname = ANY($1::text[])`, [FUNCTIONS]);
      expect(fns.rows).toEqual([]);
      await b.query(sql); // a second run (or a database already without them) changes nothing
      expect(await present(b)).toBe(0);
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      for (const t of TABLES) await b.query(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
      for (const f of FUNCTIONS) await b.query(`DROP FUNCTION IF EXISTS ${f}()`).catch(() => undefined);
      await a.end();
      await b.end();
    }
  }, 120_000);

  /**
   * The cycle of SECOND P2-1: the migration holds `apps` and waits for `memories`; a serving reader holds `memories` and asks for
   * `apps`. Postgres aborts the backend whose own deadlock check runs first, and a backend checks once, `deadlock_timeout` after its
   * wait began. The migration waited first, so with the default 1 s on both it is the one aborted, unless it is descheduled for longer
   * than the reader began waiting after it (hosted CI, 2026-12-25, #8478: the reader was aborted with 40P01, the migration then
   * applied and its refusal was null). So the order is staged, not hoped for: `readerDeadlockTimeout` is the reader's own
   * `deadlock_timeout`, long to make the migration the victim whatever the load, 1 ms to make the reader the victim.
   *
   * `SET deadlock_timeout` is superuser-only (or a role granted SET on that parameter), so on a database role that may not set it
   * the test is skipped with a message that says so, rather than failing hard at that line; the CONTROL below still proves the
   * setting took wherever it runs. Today the local role and CI's `postgres` user are both superusers, so nothing is skipped there.
   * `assertOutcome` gets what the two backends answered; it opens its own connection (`afterwards`) for what it checks after.
   */
  /** #9149: how long the test waits to see the migration blocked on `memories`; the test's own budget (120 s) is well above it. */
  const MIGRATION_WAIT_OBSERVED_MS = 30_000;
  type Outcome = { migrationErr: { code?: string } | null; readerErr: { code?: string } | null };
  const afterwards = async (check: (c: PgClient) => Promise<void>) => {
    const c = await connect();
    try { await check(c); } finally { await c.end(); }
  };
  const crossedLocks = async (ctx: TestContext, readerDeadlockTimeout: string, assertOutcome: (o: Outcome) => Promise<void>, startDelayMs = 0, stallBeforePollMs = 0) => {
    const a = await connect();
    const b = await connect();
    try {
      // The four tables with their real foreign keys (as before #5404): dropping one removes its FK triggers on `apps` and
      // `memories`, which takes ACCESS EXCLUSIVE on those PARENTS, not only on the dropped tables.
      await b.query(`CREATE TABLE app_automation_read_grant_events (id text PRIMARY KEY, app_id text REFERENCES apps(id) ON DELETE CASCADE)`);
      await b.query(`CREATE TABLE app_automation_read_grants (id text PRIMARY KEY, app_id text REFERENCES apps(id) ON DELETE CASCADE, memory_id text REFERENCES memories(id) ON DELETE CASCADE)`);
      await b.query(`CREATE TABLE app_memory_write_grant_events (id text PRIMARY KEY, app_id text REFERENCES apps(id) ON DELETE CASCADE)`);
      await b.query(`CREATE TABLE app_memory_write_grants (id text PRIMARY KEY, app_id text REFERENCES apps(id) ON DELETE CASCADE, memory_id text REFERENCES memories(id) ON DELETE CASCADE)`);
      try {
        await a.query(`SET deadlock_timeout = '${readerDeadlockTimeout}'`);
      } catch (e) {
        // 42501: this role may not set it, so the order cannot be staged; say so instead of failing at this line.
        if ((e as { code?: string }).code === '42501') ctx.skip('crossedLocks needs a database role that may SET deadlock_timeout (a superuser, or one granted SET ON PARAMETER deadlock_timeout); this role may not.');
        throw e;
      }
      expect((await a.query<{ v: string }>(`SELECT current_setting('deadlock_timeout') AS v`)).rows[0].v).toBe(readerDeadlockTimeout); // CONTROL: it took

      // The serving reader: holds memories, and will ask for apps once the migration holds apps and waits for memories.
      const bPid = (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await a.query('BEGIN');
      await a.query('SELECT 1 FROM memories LIMIT 0');
      // `startDelayMs` stages a migration whose backend is late to start (a stalled runner, #9149): the wait below must cover it.
      let migrationSettled: { code?: string } | null | undefined;
      const migration = (startDelayMs > 0 ? new Promise((r) => setTimeout(r, startDelayMs)) : Promise.resolve()).then(() => b.query(sql)).then(() => null, (e: { code?: string }) => e).then((r) => { migrationSettled = r; return r; });
      // `stallBeforePollMs` stages the test process itself stalling before its first look (#9149): the migration's own 5 s lock timeout then refuses it first.
      if (stallBeforePollMs > 0) await new Promise((r) => setTimeout(r, stallBeforePollMs));
      // Wait until the migration is blocked on memories (it then holds apps).
      // #9149: until it is OBSERVED waiting, however long a stalled runner takes (not a fixed number of tries: 100 x 50 ms gave up after
      // about 5 s and the control below then failed with "expected 0 to be 1"). The deadline is generous and says what it waited for.
      const waitDeadline = Date.now() + MIGRATION_WAIT_OBSERVED_MS;
      for (;;) {
        const w = await a.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = 'memories'::regclass AND pid = $1`, [bPid]);
        if (w.rows[0].n > 0) break;
        if (migrationSettled !== undefined) throw new Error(`the migration (backend ${bPid}) was refused or finished before it was observed waiting (${migrationSettled?.code ?? 'no error'}): the test process stalled past the migration's own 5 s lock timeout, so the cycle could not be set up`);
        if (Date.now() > waitDeadline) throw new Error(`the migration (backend ${bPid}) was not observed waiting for a lock on memories in pg_locks within ${MIGRATION_WAIT_OBSERVED_MS} ms`);
        await new Promise((r) => setTimeout(r, 50));
      }
      const held = await a.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks WHERE granted AND mode = 'AccessExclusiveLock' AND relation = 'apps'::regclass AND pid = $1`, [bPid]);
      expect(held.rows[0].n).toBe(1); // CONTROL: the cycle is really set up
      // The reader now asks for apps: a cycle.
      const readerErr = await a.query('SELECT 1 FROM apps LIMIT 0').then(() => null, (e: { code?: string }) => e);
      const migrationErr = await migration;
      await a.query('COMMIT').catch(() => undefined);
      await assertOutcome({ migrationErr, readerErr });
    } finally {
      await a.query('ROLLBACK').catch(() => undefined);
      for (const t of TABLES) await b.query(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
      await a.end();
      await b.end();
    }
  };

  it('a migration that starts 6 s late is still waited for: the order is set up, then the migration is refused with HDPRF (#9149)', async (ctx) => {
    // A runner that stalls between starting the migration and the first look at pg_locks must not fail the CONTROL below it.
    await crossedLocks(ctx, '30s', async ({ migrationErr, readerErr }) => {
      expect(migrationErr).toMatchObject({ code: 'HDPRF' });
      expect(readerErr).toBeNull();
      await afterwards(async (c) => { expect(await present(c)).toBe(4); });
    }, 6_000);
  }, 120_000);

  it('a test process that stalls past the migration\'s own 5 s lock timeout fails by saying so, not at the control (#9149)', async (ctx) => {
    await expect(crossedLocks(ctx, '30s', async () => undefined, 0, 6_000)).rejects.toThrow(/refused or finished before it was observed waiting \(HDPRF\)/);
  }, 120_000);

  it('a deadlock with a reader of memories then apps is refused with HDPRF, drops nothing, and the reader completes (SECOND P2-1)', async (ctx) => {
    // The reader checks for a cycle 30 s after it waits, so the migration (1 s) is the victim however slow the runner is.
    await crossedLocks(ctx, '30s', async ({ migrationErr, readerErr }) => {
      expect(migrationErr).toMatchObject({ code: 'HDPRF' }); // never 40P01, which stops boot and crash-loops on P3009
      expect(readerErr).toBeNull(); // the serving reader completes
      await afterwards(async (c) => {
        expect(await present(c)).toBe(4); // all or nothing: the refusal dropped no table
        await c.query(sql); // free, it applies
        expect(await present(c)).toBe(0);
      });
    });
  }, 120_000);

  it('when the serving reader is the one Postgres aborts, the migration is not refused: it applies and the reader sees 40P01 (#8478)', async (ctx) => {
    // The order a loaded runner produced by accident, staged: the reader's check (1 ms) runs before the migration's (1 s).
    await crossedLocks(ctx, '1ms', async ({ migrationErr, readerErr }) => {
      expect(readerErr).toMatchObject({ code: '40P01' }); // the reader is the victim: a retry for the serving app, not a boot failure
      expect(migrationErr).toBeNull(); // the cycle is gone, so the drop completes: nothing was refused
      await afterwards(async (c) => { expect(await present(c)).toBe(0); });
    });
  }, 120_000);
});
