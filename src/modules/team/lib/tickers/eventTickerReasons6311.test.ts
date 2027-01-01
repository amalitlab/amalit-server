/**
 * #6311 — a task or assignment event code as a ticker reason, DELIVERY half (the writes are in
 * resolvers.eventTickerReasons6311.test.ts). A ticker naming `task:<type>` wakes every worker subscribed to it, once per
 * event, at a tick, under the usual pause, floor and budget, for a caller who may read the App's tasks (cor:agt:050:21).
 * Filters: the task's tag, the current assignee's role; all that are set must match.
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
let outsider: { id: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: { id: string };
let liam: { id: string; name: string | null };
let rook: { id: string; name: string | null };

const mkUser = (n: number) =>
  db.user.create({
    data: { id: generateId(), githubId: 6_311_000 + n * 1000 + Math.floor(Math.random() * 1000), githubUsername: `ev-${n}-${generateId().slice(-8)}`, roles: ['READER'] },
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
  org = await db.organization.create({ data: { id: generateId(), name: 'ev-org', urn: `ev-org-${suffix}.com` } });
  [manager, holder, outsider] = [await mkUser(1), await mkUser(2), await mkUser(3)];
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  liam = await mkWorker('Liam');
  rook = await mkWorker('Rook', { role: 'Reviewer' });
});

const dueFor = (now = new Date(), c: Context = ctx(manager.id)) =>
  computeDueWakes({ ctx: c, app, reader: { manager: true, userId: c.userId ?? null }, requester: { userId: c.userId! }, now });
type R = { kind: string; eventId?: string; event?: string; taskId?: string; chainIndex?: number; eventType?: string; title?: string; handle?: string };
const reasonsOf = (page: Awaited<ReturnType<typeof dueFor>>, workerId: string) => (page.wakes.find((w) => w.workerId === workerId)?.wake.reasons ?? []) as R[];
const eventWakes = (page: Awaited<ReturnType<typeof dueFor>>, workerId: string) => reasonsOf(page, workerId).filter((r) => r.kind === 'TASK' && r.event === 'EVENT');
const ack = (proof: string, c: Context = ctx(manager.id)) => M.acknowledgeWakes({}, { proofs: [proof] }, c);

/** A ticker naming the given event codes, past its first tick, with `worker` subscribed from `since`. */
async function subscribed(eventReasons: string[], opts: { worker?: { id: string }; since?: Date; filters?: { eventTag?: string; eventAssigneeRole?: string }; eventSince?: Date; enabled?: boolean } = {}) {
  const ticker = await db.ticker.create({
    data: {
      id: generateId(), tickCode: 'tick.fixture', appId: app.id, ownerUserId: manager.id, name: `Ev ${generateId().slice(-4)}`, slug: `ev-${generateId().slice(-5)}`,
      cadenceSeconds: 600, anchorAt: new Date(Date.now() - 3600_000), reasons: [], eventReasons, ...(opts.filters ?? {}), eventSince: opts.eventSince ?? null, enabled: opts.enabled ?? true,
    },
  });
  await db.tickerSubscription.create({ data: { id: generateId(), tickerId: ticker.id, workerId: (opts.worker ?? liam).id, createdBy: manager.id, ...(opts.since ? { createdAt: opts.since } : { createdAt: new Date(Date.now() - 30 * MIN) }) } });
  return ticker;
}
const mkTask = (over: Record<string, unknown> = {}) =>
  db.agentTask.create({
    data: { appId: app.id, title: 'Review #42', tags: [], ownerWorkerId: liam.id, createdAt: new Date(Date.now() - 20 * MIN), ...(over.assigneeWorkerId ? { assignedAt: new Date(Date.now() - 20 * MIN) } : {}), ...over },
    select: { id: true, handle: true },
  });
const mkEvent = (taskId: string | null, type: string, over: Record<string, unknown> = {}) =>
  db.agentTeamEvent.create({ data: { appId: app.id, taskId, type, payload: { secret: 'never shown' }, ...over }, select: { id: true } });

describe('a subscriber to a ticker naming task:X receives X and not Y', () => {
  it('two workers, two tickers: each is woken for its own code only, and the wake carries the type and handle, never the payload', async () => {
    await subscribed(['task:finished'], { worker: liam });
    await subscribed(['task:cancelled'], { worker: rook });
    const t = await mkTask();
    const fin = await mkEvent(t.id, 'task.finished');
    const page = await dueFor();
    const l = eventWakes(page, liam.id);
    expect(l.map((r) => r.eventId)).toEqual([fin.id]);
    expect(l[0]).toMatchObject({ taskId: t.id, eventType: 'task.finished', title: 'Review #42', handle: t.handle, chainIndex: 1_000_000 });
    expect(JSON.stringify(page)).not.toContain('never shown');
    expect(eventWakes(page, rook.id)).toEqual([]);
    const can = await mkEvent(t.id, 'task.cancelled');
    const page2 = await dueFor();
    expect(eventWakes(page2, rook.id).map((r) => r.eventId)).toEqual([can.id]);
    expect(eventWakes(page2, liam.id).map((r) => r.eventId)).toEqual([fin.id]);
  });

  it('every subscriber is woken (QFF A), once per event: both workers get the same event', async () => {
    const t = await subscribed(['task:finished'], { worker: liam });
    await db.tickerSubscription.create({ data: { id: generateId(), tickerId: t.id, workerId: rook.id, createdBy: manager.id, createdAt: new Date(Date.now() - 30 * MIN) } });
    const ev = await mkEvent((await mkTask()).id, 'task.finished');
    const page = await dueFor();
    expect(eventWakes(page, liam.id).map((r) => r.eventId)).toEqual([ev.id]);
    expect(eventWakes(page, rook.id).map((r) => r.eventId)).toEqual([ev.id]);
  });

  it('a passive type (task:edited) wakes like any other; an assignment code wakes too', async () => {
    await subscribed(['task:edited', 'assignment:matched']);
    const t = await mkTask();
    const edited = await mkEvent(t.id, 'task.edited');
    const matched = await mkEvent(t.id, 'assignment.matched');
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId).sort()).toEqual([edited.id, matched.id].sort());
  });

  it('a task event outside the named codes, an event with no task, and an event of another App wake nobody', async () => {
    await subscribed(['task:finished']);
    const t = await mkTask();
    await mkEvent(t.id, 'task.started');
    await mkEvent(null, 'task.finished');
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    const foreign = await db.agentTask.create({ data: { appId: other.id, title: 'Foreign', ownerUserId: manager.id }, select: { id: true } });
    await db.agentTeamEvent.create({ data: { appId: other.id, taskId: foreign.id, type: 'task.finished', payload: {} } });
    // An event of another App naming this App's task id is no wake either (agent_team_events.task_id has no foreign key).
    await db.agentTeamEvent.create({ data: { appId: other.id, taskId: t.id, type: 'task.finished', payload: {} } });
    // And an event of this App naming a task of another App: no task of this App, so no wake and no foreign title.
    await db.agentTeamEvent.create({ data: { appId: app.id, taskId: foreign.id, type: 'task.finished', payload: {} } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });
});

describe('when an event is due', () => {
  it('never for an event before the subscription, nor before the ticker\'s event window; a later code addition does not replay the past', async () => {
    const t = await subscribed(['task:finished'], { since: new Date(Date.now() - 10 * MIN) });
    const task = await mkTask();
    await mkEvent(task.id, 'task.finished', { createdAt: new Date(Date.now() - 15 * MIN) });
    const after = await mkEvent(task.id, 'task.finished', { createdAt: new Date(Date.now() - 5 * MIN) });
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([after.id]);
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: new Date(Date.now() - 2 * MIN) } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('each subscription counts from its own start: a code a later ticker names does not reach back before that ticker', async () => {
    await subscribed(['task:finished'], { since: new Date(Date.now() - 30 * MIN) });
    await subscribed(['task:edited'], { since: new Date(Date.now() - 10 * MIN) });
    const task = await mkTask();
    const finished = await mkEvent(task.id, 'task.finished', { createdAt: new Date(Date.now() - 20 * MIN) });
    await mkEvent(task.id, 'task.edited', { createdAt: new Date(Date.now() - 20 * MIN) });
    const edited = await mkEvent(task.id, 'task.edited', { createdAt: new Date(Date.now() - 5 * MIN) });
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId).sort()).toEqual([finished.id, edited.id].sort());
  });

  it('not at all while the ticker is disabled, deleted, or its subscription ended; a pause silences it', async () => {
    const t = await subscribed(['task:finished']);
    await mkEvent((await mkTask()).id, 'task.finished');
    await db.ticker.update({ where: { id: t.id }, data: { enabled: false } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
    await db.ticker.update({ where: { id: t.id }, data: { enabled: true } });
    expect(eventWakes(await dueFor(), liam.id)).toHaveLength(1);
    await db.workerWakeSettings.upsert({ where: { workerId: liam.id }, create: { workerId: liam.id, pausedUntil: new Date(Date.now() + 60 * MIN) }, update: { pausedUntil: new Date(Date.now() + 60 * MIN) } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
    await db.workerWakeSettings.update({ where: { workerId: liam.id }, data: { pausedUntil: null } });
    await db.tickerSubscription.updateMany({ where: { tickerId: t.id }, data: { endedAt: new Date(), endedReason: 'UNSUBSCRIBED', endedBy: manager.id } });
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('a retired code stored on a ticker never matches', async () => {
    await subscribed(['task:retired-long-ago']);
    await mkEvent((await mkTask()).id, 'task.finished');
    expect(eventWakes(await dueFor(), liam.id)).toEqual([]);
  });

  it('delivery is recorded by the acknowledgement and no later tick holds the same event again', async () => {
    await subscribed(['task:finished']);
    const t = await mkTask();
    await mkEvent(t.id, 'task.finished');
    const page = await dueFor();
    expect(eventWakes(page, liam.id)).toHaveLength(1);
    await ack(page.wakes.find((w) => w.workerId === liam.id)!.proof);
    expect(eventWakes(await dueFor(new Date(Date.now() + 60 * MIN)), liam.id)).toEqual([]);
    const next = await mkEvent(t.id, 'task.finished');
    expect(eventWakes(await dueFor(new Date(Date.now() + 61 * MIN)), liam.id).map((r) => r.eventId)).toEqual([next.id]);
  });
});

describe('one wake per worker per event (QBR A)', () => {
  it('a worker subscribed directly and through its role Agent list, to two tickers naming the code, gets one', async () => {
    await subscribed(['task:finished']);
    const viaList = await subscribed(['task:finished'], { worker: rook });
    await db.tickerSubscription.deleteMany({ where: { tickerId: viaList.id } });
    await db.agentTickerSubscription.create({ data: { agentId: agent.id, name: viaList.name, normalizedName: viaList.name.toLowerCase(), createdAt: new Date(Date.now() - 20 * MIN) } });
    const ev = await mkEvent((await mkTask()).id, 'task.finished');
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });

  it('a code duplicating a built-in task wake (task:assigned, to the assignee) is still one wake', async () => {
    await subscribed(['task:assigned']);
    const t = await mkTask({ assigneeWorkerId: liam.id, status: 'pending' });
    const ev = await mkEvent(t.id, 'task.assigned', { subjectWorkerId: liam.id });
    const page = await dueFor();
    const mine = reasonsOf(page, liam.id).filter((r) => r.kind === 'TASK' && r.eventId === ev.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.event).toBe('ASSIGNED');
    await ack(page.wakes.find((w) => w.workerId === liam.id)!.proof);
    expect(reasonsOf(await dueFor(new Date(Date.now() + 60 * MIN)), liam.id).filter((r) => r.kind === 'TASK' && r.eventId === ev.id)).toEqual([]);
  });
});

describe('the filters: all that are set must match', () => {
  it('a tag: wakes on a finished task tagged x and not on one tagged y', async () => {
    await subscribed(['task:finished'], { filters: { eventTag: 'x' } });
    const x = await mkEvent((await mkTask({ tags: ['a', 'x'] })).id, 'task.finished');
    await mkEvent((await mkTask({ tags: ['y'] })).id, 'task.finished');
    await mkEvent((await mkTask({ tags: ['X'] })).id, 'task.finished');
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([x.id]);
  });

  it('an assignee role: only tasks assigned to that role\'s workers, case-insensitive; no assignee matches nothing', async () => {
    await subscribed(['task:finished'], { filters: { eventAssigneeRole: 'reviewer' } });
    const toRook = await mkEvent((await mkTask({ assigneeWorkerId: rook.id })).id, 'task.finished');
    await mkEvent((await mkTask({ assigneeWorkerId: liam.id })).id, 'task.finished');
    await mkEvent((await mkTask()).id, 'task.finished');
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([toRook.id]);
  });

  it('both set: the task must carry the tag AND be assigned to the role', async () => {
    await subscribed(['task:finished'], { filters: { eventTag: 'x', eventAssigneeRole: 'Reviewer' } });
    const both = await mkEvent((await mkTask({ tags: ['x'], assigneeWorkerId: rook.id })).id, 'task.finished');
    await mkEvent((await mkTask({ tags: ['x'], assigneeWorkerId: liam.id })).id, 'task.finished');
    await mkEvent((await mkTask({ tags: ['y'], assigneeWorkerId: rook.id })).id, 'task.finished');
    expect(eventWakes(await dueFor(), liam.id).map((r) => r.eventId)).toEqual([both.id]);
  });

  it('another ticker\'s filters do not narrow this one: the rule is per subscription', async () => {
    await subscribed(['task:finished'], { filters: { eventTag: 'x' } });
    await subscribed(['task:finished'], { filters: { eventTag: 'y' } });
    const y = await mkEvent((await mkTask({ tags: ['y'] })).id, 'task.finished');
    const z = await mkEvent((await mkTask({ tags: ['z'] })).id, 'task.finished');
    const ids = eventWakes(await dueFor(), liam.id).map((r) => r.eventId);
    expect(ids).toEqual([y.id]);
    expect(ids).not.toContain(z.id);
  });
});

describe('who sees the wake (cor:agt:050:21, :080:23)', () => {
  it('a caller who may not read the App\'s tasks gets no wake and no title; the same read as a manager sees both', async () => {
    await subscribed(['task:finished']);
    const ev = await mkEvent((await mkTask()).id, 'task.finished');
    // The control: a task reader gets the event wake and its title.
    const seen = await dueFor();
    expect(eventWakes(seen, liam.id).map((r) => r.eventId)).toEqual([ev.id]);
    expect(JSON.stringify(seen)).toContain('Review #42');
    // An outsider reading as a manager (the platform's own reader shape) is no task reader: the call returns, with no wake at all.
    const page = await dueFor(new Date(), ctx(outsider.id));
    expect(page.wakes).toEqual([]);
    expect(JSON.stringify(page)).not.toContain('Review #42');
  });

  it('a preview made on a caller\'s behalf is bounded by that caller\'s task reading right; the platform\'s own preview is not', async () => {
    await subscribed(['task:finished']);
    const ev = await mkEvent((await mkTask()).id, 'task.finished');
    const bounded = await computeDueWakes({ ctx: ctx(outsider.id), app, reader: { manager: true, userId: outsider.id }, requester: { userId: outsider.id }, now: new Date(), preview: true, callerBounded: true });
    expect(eventWakes(bounded, liam.id)).toEqual([]);
    expect(JSON.stringify(bounded)).not.toContain('Review #42');
    const platform = await computeDueWakes({ ctx: ctx(outsider.id), app, reader: { manager: true, userId: outsider.id }, requester: { userId: outsider.id }, now: new Date(), preview: true });
    expect(eventWakes(platform, liam.id).map((r) => r.eventId)).toEqual([ev.id]);
  });
});

describe('#6577 the dueWakes resolver projects both a REJECTED and a subscribed EVENT reason', () => {
  it('carries rejectionCode and eventType through one response, each only on its own reason', async () => {
    await subscribed(['task:finished'], { worker: liam });
    const rejectedTask = await mkTask({ status: 'backlog' });
    const rejection = await mkEvent(rejectedTask.id, 'task.rejected', { actorUserId: manager.id, payload: { code: 'refused' } });
    await db.workerDeliveryTaskEvent.create({ data: { workerId: liam.id, eventId: rejection.id, chainIndex: 0 } });
    const finishedTask = await mkTask({ title: 'Finished #43' });
    const finished = await mkEvent(finishedTask.id, 'task.finished');

    const page = await (resolvers.Query as any).dueWakes({}, { appRef: app.id }, ctx(manager.id));
    const tasks = (page.wakes.find((w: any) => w.worker.id === liam.id)?.reasons ?? []).filter((r: any) => r.kind === 'TASK').map((r: any) => r.task);
    const rejectedReason = tasks.find((t: any) => t.event === 'REJECTED');
    const eventReason = tasks.find((t: any) => t.event === 'EVENT');
    expect(rejectedReason).toMatchObject({ id: rejectedTask.id, eventId: rejection.id, rejectionCode: 'refused' });
    expect(eventReason).toMatchObject({ id: finishedTask.id, eventId: finished.id, eventType: 'task.finished' });
    expect(rejectedReason).not.toHaveProperty('eventType');
    expect(eventReason).not.toHaveProperty('rejectionCode');
  });
});
