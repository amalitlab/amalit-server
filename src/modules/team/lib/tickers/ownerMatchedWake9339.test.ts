/**
 * #9339 (cor:agt:080:01, Proposed; QAOB "choose", design A) — DELIVERY half. A ticker that names `assignment:matched` and carries
 * `eventOwnTasksOnly` wakes a subscriber only for a task it OWNS that the matcher gave to ANOTHER worker, while that assignment
 * stands and the owner has not acted on the task since. No new wake event: the wake is the ticker's `EVENT`. The writes (the
 * flag's validation and its `eventSince` rule) are in resolvers.ownerMatchedWake9339.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from './dueWakes.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let manager: { id: string };
let holder: { id: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: { id: string };
let liam: { id: string; name: string | null };
let rook: { id: string; name: string | null };

const mkUser = (n: number) =>
  db.user.create({
    data: { id: generateId(), githubId: 9_339_000 + n * 1000 + Math.floor(Math.random() * 1000), githubUsername: `ow-${n}-${generateId().slice(-8)}`, roles: ['READER'] },
    select: { id: true },
  });
const mkWorker = (name: string, extra: Record<string, unknown> = {}) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder.id, heldAt: new Date(), ...extra },
    select: { id: true, name: true },
  });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'ow-org', urn: `ow-org-${suffix}.com` } });
  [manager, holder] = [await mkUser(1), await mkUser(2)];
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  liam = await mkWorker('Liam');
  rook = await mkWorker('Rook');
});

const dueFor = (now = new Date()) => {
  const c = ctx(manager.id);
  return computeDueWakes({ ctx: c, app, reader: { manager: true, userId: c.userId ?? null }, requester: { userId: c.userId! }, now });
};
type R = { kind: string; eventId?: string; event?: string; taskId?: string; eventType?: string };
const reasonsOf = (page: Awaited<ReturnType<typeof dueFor>>, workerId: string) => (page.wakes.find((w) => w.workerId === workerId)?.wake.reasons ?? []) as R[];
const eventWakes = (page: Awaited<ReturnType<typeof dueFor>>, workerId: string) => reasonsOf(page, workerId).filter((r) => r.kind === 'TASK' && r.event === 'EVENT');
const ack = (proof: string) => M.acknowledgeWakes({}, { proofs: [proof] }, ctx(manager.id));
const proofOf = (page: Awaited<ReturnType<typeof dueFor>>, workerId: string) => page.wakes.find((w) => w.workerId === workerId)!.proof;

/** A ticker naming `assignment:matched`, past its first tick, with `worker` subscribed since 30 minutes ago. */
async function subscribed(opts: { worker?: { id: string }; own?: boolean; since?: Date; eventSince?: Date | null; reasons?: string[] } = {}) {
  const ticker = await db.ticker.create({
    data: {
      id: generateId(), tickCode: 'tick.fixture', appId: app.id, ownerUserId: manager.id, name: `Ow ${generateId().slice(-4)}`, slug: `ow-${generateId().slice(-5)}`,
      cadenceSeconds: 600, anchorAt: new Date(Date.now() - 3600_000), reasons: [], eventReasons: opts.reasons ?? ['assignment:matched'],
      eventOwnTasksOnly: opts.own ?? true, eventSince: opts.eventSince ?? null, enabled: true,
    },
  });
  await db.tickerSubscription.create({ data: { id: generateId(), tickerId: ticker.id, workerId: (opts.worker ?? liam).id, createdBy: manager.id, createdAt: opts.since ?? new Date(Date.now() - 30 * MIN) } });
  return ticker;
}
/** A task `owner` owns, given by the matcher to `assignee` 10 minutes ago, with its `assignment.matched` event. */
async function matched(opts: { owner?: { id: string } | null; assignee?: { id: string }; at?: Date; answered?: string; taskOver?: Record<string, unknown> } = {}) {
  const assignee = opts.assignee ?? rook;
  const at = opts.at ?? new Date(Date.now() - 10 * MIN);
  const task = await db.agentTask.create({
    data: {
      appId: app.id, title: 'Review #42', tags: [], createdAt: new Date(Date.now() - 20 * MIN), status: 'pending', assigneeWorkerId: assignee.id, assignedAt: at,
      ...(opts.owner === null ? { ownerUserId: manager.id } : { ownerWorkerId: (opts.owner ?? liam).id }), ...(opts.taskOver ?? {}),
    },
    select: { id: true, handle: true },
  });
  const ev = await db.agentTeamEvent.create({
    data: {
      appId: app.id, taskId: task.id, type: 'assignment.matched', subjectWorkerId: assignee.id, createdAt: at,
      payload: { type: 'assignment.matched', assignee: { workerId: assignee.id }, family: 'f', closeSessionWhenDone: false, ...(opts.answered ? { answeredWorkerId: opts.answered } : {}) },
    },
    select: { id: true },
  });
  return { task, ev };
}
const later = (taskId: string, type: string, over: Record<string, unknown> = {}) =>
  db.agentTeamEvent.create({ data: { appId: app.id, taskId, type, payload: {}, createdAt: new Date(Date.now() - 5 * MIN), ...over }, select: { id: true } });

describe('who is woken, and for what', () => {
  it('the owner of a queued task the matcher gave to another worker is woken once, as EVENT; the assignee keeps its own MATCHED', async () => {
    await subscribed();
    const { task, ev } = await matched();
    const page = await dueFor();
    const w = eventWakes(page, liam.id);
    expect(w.map((r) => r.eventId)).toEqual([ev.id]);
    expect(w[0]).toMatchObject({ taskId: task.id, eventType: 'assignment.matched' });
    expect(reasonsOf(page, rook.id).filter((r) => r.kind === 'TASK').map((r) => r.event)).toEqual(['MATCHED']);
  });

  it('not for a matched task the subscriber does not own (another worker\'s, a person\'s)', async () => {
    await subscribed();
    await matched({ owner: rook, assignee: liam });
    await matched({ owner: null });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('an owner that is also the assignee gets no EVENT wake: only the assignee\'s own wake', async () => {
    await subscribed();
    await matched({ assignee: liam });
    const page = await dueFor();
    expect(eventWakes(page, liam.id)).toEqual([]);
    expect(reasonsOf(page, liam.id).filter((r) => r.kind === 'TASK').map((r) => r.event)).toEqual(['MATCHED']);
  });

  it('a manual assignment or reassignment wakes the owner no more than before: the filter admits only assignment.matched', async () => {
    await subscribed({ reasons: ['assignment:matched', 'task:assigned', 'task:reassigned'] });
    const manual = await db.agentTask.create({ data: { appId: app.id, title: 'Manual', ownerWorkerId: liam.id, assigneeWorkerId: rook.id, assignedAt: new Date(), status: 'pending' }, select: { id: true } });
    await later(manual.id, 'task.assigned', { subjectWorkerId: rook.id });
    await later(manual.id, 'task.reassigned', { subjectWorkerId: rook.id });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('a ticker without the flag wakes for any task, as before', async () => {
    await subscribed({ own: false });
    const { ev } = await matched({ owner: rook, assignee: rook });
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });
});

describe('when the wake stops', () => {
  it('delivered once, it is not due again', async () => {
    await subscribed();
    await matched();
    const page = await dueFor();
    expect(eventWakes(page, liam.id)).toHaveLength(1);
    await ack(proofOf(page, liam.id));
    expect(eventWakes(await dueFor(new Date(Date.now() + 60 * MIN)), liam.id)).toEqual([]);
  });

  it('not once the task has ended', async () => {
    await subscribed();
    const { task } = await matched();
    await db.agentTask.update({ where: { id: task.id }, data: { status: 'cancelled', cancelledAt: new Date() } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('not once the task was reassigned (a later assignment, or another assignee now)', async () => {
    await subscribed();
    const a = await matched();
    await later(a.task.id, 'task.reassigned', { subjectWorkerId: rook.id });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
    const b = await matched({ assignee: rook });
    await db.agentTask.update({ where: { id: b.task.id }, data: { assigneeWorkerId: (await mkWorker('Third')).id } });
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).not.toContain(b.ev.id);
  });

  it('not once the owner has acted on the task since (any later event by the owner on it)', async () => {
    await subscribed();
    const { task, ev } = await matched();
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
    await later(task.id, 'task.edited', { actorWorkerId: liam.id });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('a started task (the other open status) still wakes its owner', async () => {
    await subscribed();
    const { ev } = await matched({ taskOver: { status: 'started', startedAt: new Date(Date.now() - 8 * MIN) } });
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });

  it('another worker\'s later event on the task does not end it', async () => {
    await subscribed();
    const { task, ev } = await matched();
    await later(task.id, 'task.progress', { actorWorkerId: rook.id });
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });
});

describe('a match the owner was already told about', () => {
  it('a match named in the create answer to the owner wakes no one beyond the assignee', async () => {
    await subscribed();
    await matched({ answered: liam.id });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('a match named to another creator (or none, as the recovery sweep matches) still wakes the owner', async () => {
    await subscribed();
    const named = await matched({ answered: rook.id });
    const swept = await matched();
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId).sort()).toEqual([named.ev.id, swept.ev.id].sort());
  });
});

describe('who counts as subscribed, and when', () => {
  it('two tickers naming the event, one with the flag and one without, give one wake', async () => {
    await subscribed();
    await subscribed({ own: false });
    const { ev } = await matched();
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });

  it('a match from before the subscription, or before the ticker\'s event window, wakes nobody', async () => {
    await subscribed({ since: new Date(Date.now() - 5 * MIN) });
    await matched({ at: new Date(Date.now() - 10 * MIN) });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
    await subscribed({ eventSince: new Date(Date.now() - 2 * MIN) });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('a retired owner is due nothing', async () => {
    await subscribed();
    await matched();
    await db.worker.update({ where: { id: liam.id }, data: { retiredAt: new Date() } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('an owner whose holder left the App is due nothing', async () => {
    await subscribed();
    await matched();
    await db.appMember.deleteMany({ where: { appId: app.id, userId: holder.id } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });
});

describe('the ceiling and the daily budget apply, with no exemption', () => {
  it('an owner held by the wake ceiling is woken later, once, if the wake still holds then', async () => {
    await subscribed();
    const { ev } = await matched();
    const recent = await db.agentTask.create({ data: { appId: app.id, title: 'Other', ownerWorkerId: rook.id, assigneeWorkerId: liam.id, assignedAt: new Date(), status: 'pending' }, select: { id: true } });
    const other = await db.agentTeamEvent.create({ data: { appId: app.id, taskId: recent.id, type: 'task.assigned', subjectWorkerId: liam.id, payload: {} }, select: { id: true } });
    await db.workerDeliveryTaskEvent.create({ data: { workerId: liam.id, eventId: other.id, chainIndex: 0, deliveredAt: new Date() } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
    const floorMs = (await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { tickerMinCadenceSeconds: true } })).tickerMinCadenceSeconds * 1000;
    const next = await dueFor(new Date(Date.now() + floorMs + MIN));
    expect(eventWakes(next, liam.id).map((r) => r.eventId)).toEqual([ev.id]);
    await db.workerDeliveryTaskEvent.create({ data: { workerId: liam.id, eventId: ev.id, chainIndex: 1_000_000, deliveredAt: new Date(Date.now() + floorMs) } });
    expect(eventWakes(await dueFor(new Date(Date.now() + 3 * floorMs)), liam.id)).toEqual([]);
  });

  it('a spent daily budget withholds it; the next day it is due', async () => {
    await subscribed();
    const { ev } = await matched();
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 1 } });
    const day = new Date(); day.setUTCHours(0, 0, 0, 0);
    await db.appWakeDay.create({ data: { appId: app.id, day, wakes: 1 } });
    const page = await dueFor();
    expect(eventWakes(page, liam.id)).toEqual([]);
    expect(page.withheld).toBeGreaterThan(0);
    const tomorrow = await dueFor(new Date(Date.now() + 24 * 60 * MIN));
    expect(eventWakes(tomorrow, liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });
});
