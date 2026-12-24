/**
 * #6472 — the reservation transaction of a spending `dueWakes` read waits for a lock under an explicit bound.
 *
 * It had none of its own, so Prisma's 5000 ms default applied: a read that was only waiting for the App's `wakebudget:` lock (or
 * for an authority anchor a revoker holds) failed as an unexpected error once the holder let go (alpha, 2026-12-14: 7015 ms).
 * The holders here are real transactions on a second connection, so the waits are real; nothing is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { waitForLockWaiters } from '../../../../shared/test/lockWait.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { lockWakeBudget } from '../../../platform/lib/agentTasks/appLocks.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes, WAKE_RESERVATION_BOUNDS } from './dueWakes.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.setConfig({ testTimeout: 40_000 });

const MIN = 60_000;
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
const spend = (extra: Record<string, unknown> = {}) =>
  computeDueWakes({ ctx: ctx(), app, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, ...extra });

type Hold = 'budget' | 'anchor';
/** Holds the lock the reservation transaction waits on, from another connection, until `release()`; resolves once it is held. */
async function holdLock(which: Hold) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const isHeld = new Promise<void>((r) => { held = r; });
  const tx = db.$transaction(async (t) => {
    if (which === 'budget') await lockWakeBudget(t, app.id);
    else await lockAuthorityAnchors(t, [{ kind: 'app', id: app.id }], 'exclusive');
    held();
    await gate;
  }, { timeout: 60_000 });
  await isHeld;
  return { release, done: tx };
}
const written = async () => ({
  reservations: await db.appWakeReservation.count({ where: { appId: app.id } }),
  days: await db.appWakeDay.count({ where: { appId: app.id } }),
  acks: await db.workerWakeAck.count({ where: { workerId: worker.id } }),
  events: await db.agentTeamEvent.count({ where: { appId: app.id, type: { startsWith: 'alarm.wake' } } }),
});

describe('a wait on a lock longer than the old 5 s default (#6472)', () => {
  it('the bounds are explicit, and the lock wait ends before the transaction does', () => {
    expect(WAKE_RESERVATION_BOUNDS.lockWaitMs).toBeLessThan(WAKE_RESERVATION_BOUNDS.timeoutMs);
    expect(WAKE_RESERVATION_BOUNDS.timeoutMs).toBeGreaterThan(5_000);
  });

  it.each(['budget', 'anchor'] as const)('a read that waits 6 s for the %s lock is handed its wake and reserves it', async (which) => {
    const holder = await holdLock(which);
    const read = spend();
    await waitForLockWaiters(db, 1);
    await new Promise((r) => setTimeout(r, 6_000));
    holder.release();
    await holder.done;
    const page = await read;
    expect(page.wakes.map((w) => w.workerId)).toEqual([worker.id]);
    expect((await written()).reservations).toBe(1);
  });
});

describe('a wait that outlasts the bound (#6472)', () => {
  it.each(['budget', 'anchor'] as const)('the %s lock: the read fails while it is still held, as an unexpected error, and writes nothing; the next read has its wake', async (which) => {
    const holder = await holdLock(which);
    const before = await written();
    const failed = await spend({ reservationBounds: { lockWaitMs: 400, timeoutMs: 3_000 } }).then(() => null, (e: unknown) => e);
    // Still held: the read gave up on its own bound, not because the holder let go.
    let released = false;
    void holder.done.then(() => { released = true; });
    await new Promise((r) => setImmediate(r));
    expect(released).toBe(false);
    // Postgres' own lock_timeout (55P03), not Prisma's expired transaction (P2028): the lock wait is what ended it.
    expect(failed).toMatchObject({ code: 'P2010', meta: { code: '55P03' } });
    // Not a typed refusal: the caller reads INTERNAL_SERVER_ERROR and a request id (cor:api:260:01).
    expect(failed).not.toBeInstanceOf(GraphQLError);
    expect(await written()).toEqual(before);
    holder.release();
    await holder.done;
    const next = await spend();
    expect(next.wakes.map((w) => w.workerId)).toEqual([worker.id]);
    expect((await written()).reservations).toBe(1);
  });
});
