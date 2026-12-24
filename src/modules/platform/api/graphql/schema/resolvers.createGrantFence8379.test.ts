/**
 * #8379 (from #8369 item 1; cor:agt:020:03, cor:acl:140:05): the worker arm of `createGrant` fences the caller's session row before it
 * writes, as `revokeGrant` and `withdrawGrant` do, so a session that ends between the judgement and the insert cannot leave a pending
 * grant under its id. The refusal stays the typed GRANT_REQUESTER_NOT_WORKER; a superseded session keeps SESSION_SUPERSEDED.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../../../../shared/test/lockWait.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { dropTestActions, seedReadableNodes, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let http: Server;
let base: string;
beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

let w: World;
/** #4067: node ids the requester can read (a node-typed value must name one). */
let pubNode: string;
let rawKey: string;
let sessionId: string;

async function keyFor(userId: string): Promise<string> {
  const k = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId, oauthScopes: [], keyHash: hashUserApiKey(k), keyPreview: k.slice(-4) } });
  return k;
}
async function post(key: string, session: string | null, query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(session ? { 'x-hadron-session': session } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}
const CREATE = `mutation($i:CreateGrantInput!){createGrant(input:$i){id appId action values holderKind holderId issuerUserId
  requestedByUserId requestedByWorkerId requestedBySessionId reason activatedAt revokedAt allows}}`;
const asWorker = (input: Record<string, unknown>) => post(rawKey, sessionId, CREATE, { i: input });
const rowCount = async () => Number((await db.$queryRawUnsafe<Array<{ n: bigint }>>('SELECT count(*) AS n FROM grants'))[0].n);
const entry = () => ({ entryNode: pubNode });
const selfInput = (over: Record<string, unknown> = {}) => ({
  action: 'schedule.create', values: entry(), holderKind: 'WORKER', holderRef: w.workerId, reason: 'nightly digest', ...over,
});
const code = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;

/**
 * #3829 F (George on #3814): a race is real only when the second operation is observed WAITING on the first, not after a fixed
 * sleep (which passes just as well when the second starts after the first commits). Runs `block` in its own transaction, starts
 * `start` once it holds, waits until some statement is blocked by that transaction's backend, then commits it. The blocker is
 * released in `finally`, so a failed assertion never strands a transaction.
 */
async function whileBlocking<T>(block: (tx: Prisma.TransactionClient) => Promise<void>, start: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let holding!: (pid: number) => void;
  const holdingP = new Promise<number>((r) => { holding = r; });
  const blocker = db.$transaction(async (tx) => {
    await block(tx);
    holding((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid);
    await held;
  }, { timeout: 30_000 });
  try {
    const pid = await Promise.race([holdingP, blocker.then(() => { throw new Error('the blocker ended before it held'); })]);
    const pending = start();
    pending.catch(() => undefined);
    let waited = false;
    for (let i = 0; i < 400 && !waited; i++) {
      await new Promise((r) => setTimeout(r, 25));
      // #8117: behind the blocker directly or queued behind another waiter.
      waited = (await lockWaitersBehind(db, pid)).size > 0;
    }
    expect(waited, 'the operation under test waited on the blocker').toBe(true);
    release();
    await blocker;
    return await pending;
  } finally {
    release();
    await blocker.catch(() => undefined);
  }
}

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  [pubNode] = await seedReadableNodes(w.orgId, 1);
  await upsertPlatformActions(db);
  const org = await db.organization.findUniqueOrThrow({ where: { id: w.orgId } });
  for (const userId of [w.userId, w.user2Id]) await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'CONTRIBUTOR' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: w.userId } });
  sessionId = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: w.userId, workerId: w.workerId, agentId: w.agentId } })).id;
  rawKey = await keyFor(w.userId);
});


describe('#8379: the worker arm of createGrant fences the caller\'s session row, as revokeGrant and withdrawGrant do', () => {
  it('fence: a session that ends while the create waits for its row writes no grant and answers GRANT_REQUESTER_NOT_WORKER', async () => {
    const r = await whileBlocking(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${sessionId} FOR UPDATE`;
      await tx.$executeRaw`UPDATE sessions SET ended_at = (clock_timestamp() AT TIME ZONE 'UTC'), end_reason = 'ended' WHERE id = ${sessionId}`;
    }, () => asWorker(selfInput()));
    expect(r.data?.createGrant ?? null).toBeNull();
    expect(code(r)).toBe('GRANT_REQUESTER_NOT_WORKER');
    expect(await rowCount()).toBe(0);
  });

  it('a session that is open writes the grant as before', async () => {
    const r = await asWorker(selfInput());
    expect(code(r)).toBeUndefined();
    expect(r.data.createGrant.requestedBySessionId).toBe(sessionId);
    expect(await rowCount()).toBe(1);
  });

  it('a session that ended as superseded keeps SESSION_SUPERSEDED, and nothing is written', async () => {
    const next = await db.session.create({ data: { id: generateId(), appId: w.appId, userId: w.userId, workerId: w.workerId, agentId: w.agentId } });
    await db.session.update({ where: { id: sessionId }, data: { endedAt: new Date(), endReason: 'superseded', supersededBySessionId: next.id } });
    const r = await asWorker(selfInput());
    expect(r.data?.createGrant ?? null).toBeNull();
    expect(code(r)).toBe('SESSION_SUPERSEDED');
    expect(await rowCount()).toBe(0);
  });
  // #8385 security P2: the bind that supersedes a session locks the worker row FOR UPDATE and then ends the session; the fence must take the
  // worker row (shared) before the session row, in that order, or the two deadlock (40P01) and the caller gets a server error.
  it('a superseding bind that holds the worker row and then ends the session: the create answers GRANT_REQUESTER_NOT_WORKER, no deadlock, nothing written', async () => {
    const next = await db.session.create({ data: { id: generateId(), appId: w.appId, userId: w.userId, workerId: w.workerId, agentId: w.agentId } });
    // The bind's order: the worker row first, then the session row. whileBlocking cannot hold the second statement back until the create
    // waits, so this one drives the transaction itself: lock the worker, start the create, see it wait, then end the session.
    let pending!: Promise<any>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${w.workerId} FOR UPDATE`;
      const pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      pending = asWorker(selfInput());
      pending.catch(() => undefined);
      let waited = false;
      for (let i = 0; i < 400 && !waited; i++) {
        await new Promise((r) => setTimeout(r, 25));
        waited = (await lockWaitersBehind(db, pid)).size > 0;
      }
      expect(waited, 'the create waited on the worker row').toBe(true);
      await tx.$executeRaw`UPDATE sessions SET ended_at = (clock_timestamp() AT TIME ZONE 'UTC'), end_reason = 'superseded', superseded_by_session_id = ${next.id} WHERE id = ${sessionId}`;
    }, { timeout: 30_000 });
    const r = await pending;
    expect(r.data?.createGrant ?? null).toBeNull();
    expect(code(r)).toBe('GRANT_REQUESTER_NOT_WORKER');
    expect(await rowCount()).toBe(0);
  });
});
