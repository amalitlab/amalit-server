/**
 * #6242 (the contract step of #6159/#6241; ruling QWV = yes, Holger 2026-12-22; hrn:node:hadronmemory.com:specs:cor:agt:080:24):
 * the AppGrant names `workers.staff` and `app.members` left the closed list. What this file pins:
 *
 *  1. an older client that still sends either name (grantApp, revokeAppGrant, the appWorkerGrants filter) is refused by GraphQL as an
 *     unknown enum value, and nothing is written. The exact answer, which the issue asks this file to name: an inline literal fails
 *     VALIDATION (code GRAPHQL_VALIDATION_FAILED, message `Value "X" does not exist in "AppGrantName" enum.`); a variable fails
 *     COERCION, which the server's error boundary conceals (message `Invalid GraphQL variable input.`, code BAD_USER_INPUT,
 *     extensions.inputRefusal VARIABLE_COERCION; formatError.ts, #5571). No new error code is introduced;
 *  2. a caller that skips GraphQL validation still gets the typed bad-input error, and the database refuses a stored name;
 *  3. the one name left still works;
 *  4. the migration 20261223230000: refuses with HDPRF when ANY app_grants row (live or ended) carries either name, counting the two
 *     apart and deleting nothing; otherwise it tightens chk_app_grants_shape, and replays.
 *
 * The signed Grant ACTIONS of the same names stay; that pin is in resolvers.staffMember3308.test.ts ("#6242 ... still authorizes").
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError, VARIABLE_COERCION_REFUSAL } from '../../../core/api/graphql/formatError.js';

const M = resolvers.Mutation as any;
const REMOVED = [['WORKERS_STAFF', 'workers.staff'], ['APP_MEMBERS', 'app.members']] as const;
const CONCEALED = 'Invalid GraphQL variable input.';
const MIGRATION = readFileSync(new URL('../../../../../prisma/migrations/20261223230000_app_grant_names_contract/migration.sql', import.meta.url), 'utf8');

let f: Awaited<ReturnType<typeof fixture>>;
async function fixture() {
  const holder = await db.user.create({ data: { handle: 'contract-holder', roles: ['READER'] } });
  const org = await db.organization.create({ data: { name: 'Contract names', urn: 'contract6242.test' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'contract6242.test:team' } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Role', urn: 'contract6242.test:role' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'GrantHolder', slug: 'grant-holder', heldByUserId: holder.id } });
  const second = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Second', slug: 'second' } });
  return { holder, org, app, agent, worker, second };
}
beforeEach(async () => { await cleanDb(db); f = await fixture(); });
const person = (): Context => ({ workerCredential: null, db, userId: f.holder.id, roles: ['READER'] });

/** One GraphQL operation as a client would send it: the real schema validation and the server's own error boundary (formatError). */
async function run(query: string, variables: Record<string, unknown> = {}) {
  const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
  try {
    const res = await server.executeOperation({ query, variables }, { contextValue: person() });
    if (res.body.kind !== 'single') throw new Error('Expected one response');
    return res.body.singleResult;
  } finally { await server.stop(); }
}
const rows = () => db.appGrant.count({ where: { appId: f.app.id } });

describe('#6242 an older client that still sends a removed name is refused', () => {
  for (const [wire, stored] of REMOVED) {
    const NOT_IN_ENUM = `Value "${wire}" does not exist in "AppGrantName" enum.`;

    it(`${wire}: grantApp, inline and as a variable, is a GraphQL enum-value error and writes nothing`, async () => {
      const inline = await run(`mutation($a:String!,$w:String!){grantApp(appRef:$a,workerRef:$w,name:${wire}){name}}`, { a: f.app.id, w: f.worker.id });
      expect(inline.data, 'inline').toBeUndefined();
      expect(inline.errors?.[0].message, 'inline').toBe(NOT_IN_ENUM);
      expect(inline.errors?.[0].extensions?.code, 'inline').toBe('GRAPHQL_VALIDATION_FAILED');
      const variable = await run('mutation($a:String!,$w:String!,$n:AppGrantName!){grantApp(appRef:$a,workerRef:$w,name:$n){name}}', { a: f.app.id, w: f.worker.id, n: wire });
      expect(variable.data, 'variable').toBeUndefined();
      expect(variable.errors?.[0].message, 'variable').toBe(CONCEALED);
      expect(variable.errors?.[0].extensions, 'variable').toMatchObject({ code: 'BAD_USER_INPUT', inputRefusal: VARIABLE_COERCION_REFUSAL });
      expect(await rows()).toBe(0);
    });

    it(`${wire}: revokeAppGrant and the appWorkerGrants name filter are refused the same way`, async () => {
      const revoke = await run('mutation($a:String!,$w:String!,$n:AppGrantName!){revokeAppGrant(appRef:$a,workerRef:$w,name:$n){name}}', { a: f.app.id, w: f.worker.id, n: wire });
      expect(revoke.errors?.[0].message).toBe(CONCEALED);
      expect(revoke.errors?.[0].extensions).toMatchObject({ code: 'BAD_USER_INPUT', inputRefusal: VARIABLE_COERCION_REFUSAL });
      const list = await run('query($a:String!,$n:AppGrantName){appWorkerGrants(appRef:$a,name:$n){total}}', { a: f.app.id, n: wire });
      expect(list.data).toBeUndefined();
      expect(list.errors?.[0].message).toBe(CONCEALED);
      const listInline = await run(`query($a:String!){appWorkerGrants(appRef:$a,name:${wire}){total}}`, { a: f.app.id });
      expect(listInline.errors?.[0].message).toBe(NOT_IN_ENUM);
    });

    it(`${wire}: a caller that skips GraphQL validation gets the typed bad-input error, and the database refuses ${stored}`, async () => {
      const args = { appRef: f.app.id, workerRef: f.worker.id, name: wire };
      await expect(M.grantApp({}, args, person())).rejects.toMatchObject({ message: 'Unknown grant name.', extensions: { code: 'BAD_USER_INPUT' } });
      await expect(M.revokeAppGrant({}, args, person())).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      await expect(db.appGrant.create({ data: { appId: f.app.id, granteeWorkerId: f.worker.id, name: stored, grantedBy: f.holder.id } })).rejects.toThrow(/chk_app_grants_shape/);
      expect(await rows()).toBe(0);
    });
  }

  it('the one name left still round-trips: give, give again (idempotent), revoke', async () => {
    const ok = await run('mutation($a:String!,$w:String!){grantApp(appRef:$a,workerRef:$w,name:TICKER_SUBSCRIBE_WORKERS){id name revokedAt}}', { a: f.app.id, w: f.worker.id });
    expect(ok.errors).toBeUndefined();
    expect(ok.data).toMatchObject({ grantApp: { name: 'TICKER_SUBSCRIBE_WORKERS', revokedAt: null } });
    const again = await run('mutation($a:String!,$w:String!){grantApp(appRef:$a,workerRef:$w,name:TICKER_SUBSCRIBE_WORKERS){id}}', { a: f.app.id, w: f.worker.id });
    expect((again.data as any).grantApp.id).toBe((ok.data as any).grantApp.id);
    await M.revokeAppGrant({}, { appRef: f.app.id, workerRef: f.worker.id, name: 'TICKER_SUBSCRIBE_WORKERS' }, person());
    expect((await db.appGrant.findFirstOrThrow({ where: { appId: f.app.id } })).revokedAt).not.toBeNull();
  });
});

describe('#6242 the migration: HDPRF while any row carries a removed name, otherwise the CHECK is tightened', () => {
  const OLD_LIST = "'ticker.subscribe-workers', 'workers.staff', 'app.members'";
  type Row = { name: string; worker: 'worker' | 'second'; ended?: boolean };

  /**
   * One connection, one transaction that always rolls back: the CHECK is put back to the pre-#6242 list, the rows are written, the
   * migration file runs, and what it left is read before the rollback. A refusal is read under a savepoint, so the row count shows
   * the migration deleted nothing.
   */
  async function replay(seed: Row[], times = 1) {
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    const out: { refusal: null | { code?: string; detail?: string; message: string }; rowsAfter: string[]; checkList: string[]; oldNameStillStorable: boolean | null } =
      { refusal: null, rowsAfter: [], checkList: [], oldNameStillStorable: null };
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE app_grants DROP CONSTRAINT chk_app_grants_shape');
      await c.query(`ALTER TABLE app_grants ADD CONSTRAINT chk_app_grants_shape CHECK (name IN (${OLD_LIST}))`);
      for (const r of seed) {
        await c.query(
          `INSERT INTO app_grants (id, app_id, grantee_worker_id, name, granted_by, granted_at, revoked_at, revoked_by)
           VALUES ($1, $2, $3, $4, $5, now(), ${r.ended ? 'now()' : 'NULL'}, ${r.ended ? '$5' : 'NULL'})`,
          [generateId(), f.app.id, r.worker === 'worker' ? f.worker.id : f.second.id, r.name, f.holder.id],
        );
      }
      await c.query('SAVEPOINT before_migration');
      try {
        for (let i = 0; i < times; i++) await c.query(MIGRATION);
      } catch (e) {
        const err = e as { code?: string; detail?: string; message: string };
        out.refusal = { code: err.code, detail: err.detail, message: err.message };
        await c.query('ROLLBACK TO SAVEPOINT before_migration');
      }
      out.rowsAfter = (await c.query('SELECT name || CASE WHEN revoked_at IS NULL THEN \':live\' ELSE \':ended\' END AS k FROM app_grants ORDER BY name, revoked_at NULLS FIRST')).rows.map((r) => r.k);
      if (!out.refusal) {
        const def = (await c.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_app_grants_shape'")).rows[0].def as string;
        out.checkList = [...def.matchAll(/'([^']+)'::text/g)].map((x) => x[1]).sort();
        await c.query('SAVEPOINT probe');
        try {
          await c.query("INSERT INTO app_grants (id, app_id, grantee_worker_id, name) VALUES ($1, $2, $3, 'workers.staff')", [generateId(), f.app.id, f.second.id]);
          out.oldNameStillStorable = true;
        } catch { out.oldNameStillStorable = false; }
        await c.query('ROLLBACK TO SAVEPOINT probe');
      }
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
    return out;
  }

  it('with no row of a removed name it tightens the CHECK to the one name, keeps the other rows (live and ended), and replays', async () => {
    const seed: Row[] = [{ name: 'ticker.subscribe-workers', worker: 'worker' }, { name: 'ticker.subscribe-workers', worker: 'second', ended: true }];
    const once = await replay(seed);
    expect(once.refusal).toBeNull();
    expect(once.checkList).toEqual(['ticker.subscribe-workers']);
    expect(once.oldNameStillStorable).toBe(false);
    expect(once.rowsAfter).toEqual(['ticker.subscribe-workers:live', 'ticker.subscribe-workers:ended']);
    const twice = await replay(seed, 2);
    expect(twice.refusal).toBeNull();
    expect(twice.rowsAfter).toEqual(once.rowsAfter);
  });

  it('with an empty table it tightens too', async () => {
    const r = await replay([]);
    expect(r.refusal).toBeNull();
    expect(r.checkList).toEqual(['ticker.subscribe-workers']);
  });

  for (const name of ['workers.staff', 'app.members']) {
    it(`a LIVE ${name} row: refuses with HDPRF, names the count, and deletes nothing`, async () => {
      const r = await replay([{ name, worker: 'worker' }, { name: 'ticker.subscribe-workers', worker: 'second' }]);
      expect(r.refusal?.code).toBe('HDPRF');
      expect(r.refusal?.detail).toBe('live rows: 1, ended (revoked) rows: 0');
      expect(r.rowsAfter).toEqual([`${name}:live`, 'ticker.subscribe-workers:live'].sort());
    });

    it(`an ENDED (revoked) ${name} row: refuses with HDPRF too, counted apart, and is kept as history`, async () => {
      const r = await replay([{ name, worker: 'worker', ended: true }]);
      expect(r.refusal?.code).toBe('HDPRF');
      expect(r.refusal?.detail).toBe('live rows: 0, ended (revoked) rows: 1');
      expect(r.rowsAfter).toEqual([`${name}:ended`]);
    });
  }

  it('live and ended rows together are counted apart in the one refusal', async () => {
    const r = await replay([
      { name: 'workers.staff', worker: 'worker' },
      { name: 'app.members', worker: 'worker', ended: true },
      { name: 'app.members', worker: 'second', ended: true },
    ]);
    expect(r.refusal?.code).toBe('HDPRF');
    expect(r.refusal?.detail).toBe('live rows: 1, ended (revoked) rows: 2');
    expect(r.rowsAfter).toHaveLength(3);
  });
});
