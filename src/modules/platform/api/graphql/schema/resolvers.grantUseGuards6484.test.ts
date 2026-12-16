/**
 * #6484 (follow-ups of the #6471 review; cor:acl:140:03, the use-recording door): the CALLER gate of `recordGrantUse` and its re-reads
 * under lock. The resolver is called directly, with a database client that lets a test act at one exact point: just before the
 * transaction opens (after the unlocked checks passed), or between two statements inside it. Over the wire the door is pinned in
 * resolvers.grantUse6405.test.ts; every case here has the same positive control, so a refusal is never the fixture's.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { requestActorStorage } from '../../../../../shared/lib/requestActor.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
import { grantUseMutations } from './resolvers.grantUse.js';

const TERMS = { target: 'logs', 'query-shape': 'counts' };
let w: World;
let session: string;
let grantId: string;

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: w.userId, role: 'CONTRIBUTOR' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: w.userId } });
  session = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: w.userId, workerId: w.workerId, agentId: w.agentId } })).id;
  grantId = await insertGrantUnguarded(w, {
    user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS, max_uses: 1,
    activated_at: raw(`${DB_NOW} - interval '1 minute'`), starts_at: raw(`${DB_NOW} - interval '1 minute'`), expires_at: raw(`${DB_NOW} + interval '1 hour'`),
  });
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

interface Hooks {
  /** Runs after the unlocked checks, before the transaction opens. */
  beforeTx?: () => Promise<unknown>;
  /** Runs inside the transaction after each raw read, with the statement's text and the same transaction. */
  afterRead?: (sql: string, tx: Prisma.TransactionClient) => Promise<unknown>;
}
interface Seen { transactions: number; reads: string[] }

/** The shared client, its transactions counted and interrupted at the points `hooks` names. Nothing is replaced: every statement runs. */
function watched(hooks: Hooks, seen: Seen): Context['db'] {
  const inTx = (tx: Prisma.TransactionClient) => new Proxy(tx, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key !== '$queryRaw') return value;
      return async (query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
        const rows = await (value as (...a: unknown[]) => Promise<unknown>).call(target, query, ...values);
        const sql = 'sql' in query ? query.sql : query.join('?');
        seen.reads.push(sql);
        await hooks.afterRead?.(sql, target);
        return rows;
      };
    },
  });
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key !== '$transaction') return value;
      return async (work: (tx: Prisma.TransactionClient) => Promise<unknown>, options: unknown) => {
        seen.transactions += 1;
        await hooks.beforeTx?.();
        return (target.$transaction as (f: typeof work, o: unknown) => Promise<unknown>)((tx) => work(inTx(tx)), options);
      };
    },
  }) as unknown as Context['db'];
}

/** One call by the worker's own session, with `over` changing who is asking. Answers the code, or RECORDED. */
async function call(over: Partial<Context> = {}, hooks: Hooks = {}): Promise<Seen & { answer: string }> {
  const seen: Seen = { transactions: 0, reads: [] };
  const ctx = { db: watched(hooks, seen), transport: 'graphql', userId: w.userId, clientId: `user:${w.userId}`, sessionId: session, roles: ['READER'], ...over } as unknown as Context;
  const answer = await requestActorStorage.run({ workerId: w.workerId, agentId: w.agentId, userId: w.userId }, async () => {
    try {
      await grantUseMutations.recordGrantUse(null, { grantRef: grantId, values: TERMS, detail: 'counting log lines' }, ctx);
      return 'RECORDED';
    } catch (e) {
      const code = (e as { extensions?: { code?: string } }).extensions?.code;
      if (!code) throw e;
      return code;
    }
  });
  return { ...seen, answer };
}
/**
 * The session reaches its hard expiry at exactly this point of the call, and the clock then moves past it. The expiry lies AFTER the
 * transaction began, so only a check on the running clock refuses: one on the transaction's start time would still read it open.
 */
const expire = async (tx: Prisma.TransactionClient) => {
  const [{ later }] = await tx.$queryRaw<Array<{ later: boolean }>>`UPDATE sessions SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') WHERE id = ${session}
    RETURNING expires_at > (now() AT TIME ZONE 'UTC') AS later`;
  expect(later, 'the expiry falls after the transaction began').toBe(true);
  await tx.$executeRaw`SELECT pg_sleep(0.05)`;
};
const uses = async () => ({
  count: (await db.$queryRaw<Array<{ use_count: number }>>`SELECT use_count FROM grants WHERE id = ${grantId}`)[0].use_count,
  events: await db.grantEvent.count({ where: { grantId, action: 'USE' } }),
});
const NOTHING = { count: 0, events: 0 };
const SESSION_OPEN = /FROM sessions WHERE id = .* AND ended_at IS NULL/s;
const GRANT_LOCK = /FROM grants .*FOR UPDATE/s;

describe('only a worker session may record (item 1)', () => {
  it('control: the worker\'s own session records, in one transaction that checks the session before the grant row lock and after it', async () => {
    const r = await call();
    expect(r).toMatchObject({ answer: 'RECORDED', transactions: 1 });
    const steps = r.reads.flatMap((s) => (SESSION_OPEN.test(s) ? ['session'] : GRANT_LOCK.test(s) ? ['grant lock'] : []));
    expect(steps).toEqual(['session', 'session', 'grant lock', 'session']);
    expect(await uses()).toEqual({ count: 1, events: 1 });
  });

  it('a run acting for the same person, with the same worker and session on the request, is refused', async () => {
    expect(await call({ clientId: `run:${generateId()}`, appId: w.appId })).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 0 });
    expect(await uses()).toEqual(NOTHING);
  });

  it('an App key, with the same worker and session on the request, is refused', async () => {
    expect(await call({ userId: undefined, clientId: undefined, appId: w.appId, appKeyId: generateId() })).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 0 });
    expect(await uses()).toEqual(NOTHING);
  });
});

describe('a request that may not write is refused before any lock is taken (item 4)', () => {
  it('a request whose named session was refused, though its connection still carries a live worker', async () => {
    expect(await call({ sessionBindingRefused: true })).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 0 });
    expect(await uses()).toEqual(NOTHING);
  });

  it('an impersonated request', async () => {
    const impersonation = { adminUserId: w.user2Id, orgId: w.orgId } as unknown as Context['impersonation'];
    expect(await call({ impersonation })).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 0 });
    expect(await uses()).toEqual(NOTHING);
  });

  it('an uninstalled App, and a deleted one', async () => {
    await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } });
    expect(await call()).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 0 });
    await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: null, deletedAt: new Date() } });
    expect(await call()).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 0 });
    expect(await uses()).toEqual(NOTHING);
  });
});

describe('what changed between the first check and the lock is judged again under it (items 2, 4)', () => {
  it('the App is uninstalled: the shared anchor\'s denial reads as a missing grant', async () => {
    const r = await call({}, { beforeTx: () => db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } }) });
    expect(r).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 1 });
    expect(await uses()).toEqual(NOTHING);
  });

  it('the person loses their place in the App: the caller gate, asked again on the locked state, refuses', async () => {
    const r = await call({}, { beforeTx: () => db.orgMember.updateMany({ where: { userId: w.userId }, data: { deletedAt: new Date() } }) });
    expect(r).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 1 });
    expect(r.reads.some((s) => GRANT_LOCK.test(s)), 'the grant row was never locked').toBe(false);
    expect(await uses()).toEqual(NOTHING);
  });

  it('the session ends: refused at the first check after its lock, before the caller gate is asked again', async () => {
    const r = await call({}, { beforeTx: () => db.session.update({ where: { id: session }, data: { endedAt: new Date() } }) });
    expect(r).toMatchObject({ answer: 'GRANT_NOT_FOUND', transactions: 1 });
    expect(r.reads[r.reads.length - 1], 'the check is the last statement of the transaction').toMatch(SESSION_OPEN);
    expect(r.reads[r.reads.length - 2], 'and it follows the session\'s own lock').toMatch(/FROM sessions WHERE id = .* FOR SHARE/s);
    expect(await uses()).toEqual(NOTHING);
  });

  it('the session expires after the first check passed: the second check refuses', async () => {
    let checks = 0;
    const r = await call({}, {
      afterRead: async (sql, tx) => { if (SESSION_OPEN.test(sql) && (checks += 1) === 1) await expire(tx); },
    });
    expect([r.answer, checks]).toEqual(['GRANT_NOT_FOUND', 2]);
    expect(r.reads.some((s) => GRANT_LOCK.test(s)), 'the grant row was never locked').toBe(false);
    expect(await uses()).toEqual(NOTHING);
  });

  it('the session expires while the call waits for the GRANT ROW, after both checks passed: judged again before the spend', async () => {
    const r = await call({}, {
      afterRead: async (sql, tx) => { if (GRANT_LOCK.test(sql)) await expire(tx); },
    });
    expect(r.reads.some((s) => GRANT_LOCK.test(s)), 'both earlier checks passed').toBe(true);
    expect(r.answer).toBe('GRANT_NOT_FOUND');
    expect(await uses()).toEqual(NOTHING);
  });
});

describe('a denial is known by its code, never by its words (item 5)', () => {
  const failing = (error: Error) => call({}, { beforeTx: () => Promise.reject(error) });

  it('a typed denial reads as a missing grant, whatever it says', async () => {
    expect((await failing(authorizationDenied())).answer).toBe('GRANT_NOT_FOUND');
    expect((await failing(authorizationDenied('You may not do that.'))).answer).toBe('GRANT_NOT_FOUND');
  });

  it('a fault that only says Forbidden stays a fault', async () => {
    await expect(failing(new Error('Forbidden'))).rejects.toThrow(/^Forbidden$/);
  });
});
