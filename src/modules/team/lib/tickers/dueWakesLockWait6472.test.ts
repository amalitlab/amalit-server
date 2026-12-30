/**
 * #6472 — the reservation transaction of a spending `dueWakes` read waits for a lock under an explicit bound.
 *
 * It had none of its own, so Prisma's 5000 ms default applied: a read that was only waiting for the App's `wakebudget:` lock (or
 * for an authority anchor a revoker holds) failed as an unexpected error once the holder let go (alpha, 2026-12-14: 7015 ms).
 * The holders here are real transactions on a second connection, so the waits are real; nothing is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { formatGraphQLError } from '../../../core/api/graphql/formatError.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../../shared/test/lockWait.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { lockWakeBudget } from '../../../platform/lib/agentTasks/appLocks.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { WAKE_RESERVATION_BOUNDS } from './dueWakes.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.setConfig({ testTimeout: 40_000 });

const MIN = 60_000;
const Q = resolvers.Query as any;
let org: { id: string; urn: string };
let manager: { id: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let worker: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'lw-org', urn: `lw-org-${suffix}.com` } });
  manager = await db.user.create({ data: { id: generateId(), githubId: 6_472_000 + Math.floor(Math.random() * 999), githubUsername: `lw-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const boss = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Boss', slug: 'boss' }, select: { id: true } });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Liam', slug: 'liam', reportsToWorkerId: boss.id }, select: { id: true } });
  // One due wake: a task assigned to the worker long ago.
  const old = new Date(Date.now() - 600 * MIN);
  const task = await db.agentTask.create({ data: { appId: app.id, title: 'Task', ownerWorkerId: boss.id, assigneeWorkerId: worker.id, assignedAt: old, createdAt: old }, select: { id: true } });
  await db.agentTeamEvent.create({ data: { appId: app.id, type: 'task.assigned', taskId: task.id, subjectWorkerId: worker.id, createdAt: old } });
});

const ctx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;
/** The spending read, through the resolver the pollers call, so what the caller writes after the compute is part of it. */
const spend = () => Q.dueWakes({}, { appRef: app.id }, ctx());
const ids = (page: { wakes: Array<{ worker: { id: string } }> }) => page.wakes.map((w) => w.worker.id);

type Hold = 'budget' | 'anchor';
/** Holds the lock the reservation transaction waits on, from another connection, until `release()`; resolves once it is held. */
async function holdLock(which: Hold) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: (pid: number) => void;
  const isHeld = new Promise<number>((r) => { held = r; });
  const done = db.$transaction(async (t) => {
    if (which === 'budget') await lockWakeBudget(t, app.id);
    else await lockAuthorityAnchors(t, [{ kind: 'app', id: app.id }], 'exclusive');
    held(await backendPid(t));
    await gate;
  }, { timeout: 60_000 });
  const pid = await isHeld;
  return { release, done, pid };
}
/** Runs `body` with a lock held, and lets it go however `body` ends: a failed assertion must not leave it up for the next test. */
async function whileHeld<T>(which: Hold, body: () => Promise<T>): Promise<T> {
  const holder = await holdLock(which);
  try {
    return await body();
  } finally {
    holder.release();
    await holder.done;
  }
}
async function withBounds<T>(bounds: { lockWaitMs: number; timeoutMs: number }, body: () => Promise<T>): Promise<T> {
  const saved = { ...WAKE_RESERVATION_BOUNDS };
  Object.assign(WAKE_RESERVATION_BOUNDS, bounds);
  try {
    return await body();
  } finally {
    Object.assign(WAKE_RESERVATION_BOUNDS, saved);
  }
}
const written = async () => ({
  reservations: await db.appWakeReservation.count({ where: { appId: app.id } }),
  days: await db.appWakeDay.count({ where: { appId: app.id } }),
  acks: await db.workerWakeAck.count({ where: { workerId: worker.id } }),
  deliveries: await db.workerDeliveryChannel.count({ where: { workerId: worker.id } }),
  wakeAlarms: await db.agentTeamEvent.count({ where: { appId: app.id, type: { startsWith: 'alarm.wake' } } }),
});
const eventually = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
};

describe('a wait on a lock longer than the old 5 s default (#6472)', () => {
  it.each(['budget', 'anchor'] as const)('a read that waits 6 s for the %s lock is handed its wake and reserves it', async (which) => {
    const holder = await holdLock(which);
    let page: any;
    try {
      const read = spend();
      read.catch(() => undefined); // judged below, once the lock is let go
      await waitForLockWaitersBlockedBy(db, holder.pid);
      await new Promise((r) => setTimeout(r, 6_000));
      holder.release();
      await holder.done;
      page = await read;
    } finally {
      holder.release();
      await holder.done;
    }
    expect(ids(page)).toEqual([worker.id]);
    expect((await written()).reservations).toBe(1);
  });
});

describe('a wait that outlasts the bound (#6472)', () => {
  const SHORT = { lockWaitMs: 400, timeoutMs: 3_000 };

  it.each(['budget', 'anchor'] as const)('the %s lock: the read fails, as an unexpected error with a request id, and writes nothing; the next read has its wake', async (which) => {
    const before = await written();
    const failed = await withBounds(SHORT, () => whileHeld(which, () => spend().then(() => null, (e: unknown) => e)));
    // Postgres' own lock_timeout (55P03), not Prisma's expired transaction (P2028): the lock wait is what ended it.
    expect(failed).toMatchObject({ code: 'P2010', meta: { code: '55P03' } });
    // What the client reads: INTERNAL_SERVER_ERROR and a request id, through the server's own error mapping (cor:api:260:01).
    const formatted = formatGraphQLError(
      { message: (failed as Error).message, extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      new GraphQLError((failed as Error).message, { originalError: failed as Error }),
    );
    expect(formatted.extensions).toEqual({ code: 'INTERNAL_SERVER_ERROR', requestId: expect.any(String) });
    expect(await written()).toEqual(before);
    const next = await spend();
    expect(ids(next)).toEqual([worker.id]);
    expect((await written()).reservations).toBe(1);
  });

  it('with the budget spent: a read that times out writes no charge, notice or alarm; the read after it writes them', async () => {
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 0 } });
    const before = await written();
    const failed = await withBounds(SHORT, () => whileHeld('budget', () => spend().then(() => null, (e: unknown) => e)));
    expect(failed).toMatchObject({ code: 'P2010', meta: { code: '55P03' } });
    // Give any write the failed read might have started in the background time to land.
    await new Promise((r) => setTimeout(r, 500));
    expect(await written()).toEqual(before);
    expect(before.wakeAlarms).toBe(0);
    // The control: the same read, not timing out, withholds the wake and raises the day's budget alarm (so the zero above means something).
    const next = await spend();
    expect(next.status).toBe('WAKE_BUDGET_EXHAUSTED');
    expect(next.withheld).toBe(1);
    await eventually(async () => (await written()).wakeAlarms === 1);
    expect((await written()).wakeAlarms).toBe(1);
  });
});
