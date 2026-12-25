/**
 * #6207 — a started task waiting on a gate raises no no-progress alarm (hrn:node:hadronmemory.com:specs:cor:agt:050:15,
 * exception "A task waiting on a gate"; hrn:node:hadronmemory.com:specs:cor:agt:060:07).
 *
 * Holger: QDS A (2026-12-07), QEA A, QEB A, QEC B (2026-12-08). The mark is a reason and an end time on the STARTED
 * task, not a status. The assignee, or anyone who may assign the task, sets, renews and clears it, and each act is a
 * task event naming the actor. It ends on a clear, at its end time (capped per App, default 24 hours), or when the task
 * finishes, is cancelled or loses its assignee. The no-progress window then counts from the wait's end. Same cast and
 * scenario clock as stallProject5915.test.ts. The door's pins run on the real clock, because the end time is judged
 * against `now`.
 */
import { useTeamEventHorizonTimeout } from '../../../../shared/test/teamEventHorizon.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { readFileSync } from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { taskStallTick } from '../../jobs/taskStallEvaluator.js';
import { STALL_EVENT_TYPE } from './stall.js';
import { loadAppModelGroups, loadWorkerWorkStates, matchQueuedTasks, parseRequirements, skipReasonsOf } from './matcher.js';
import { generateId } from '../../../../shared/lib/id.js';
useTeamEventHorizonTimeout();

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

const DAY = '2026-10-09';
const at = (hhmm: string): Date => new Date(`${DAY}T${hhmm.length === 5 ? `${hhmm}:00` : hhmm}Z`);
const MINUTE = 60_000;

function ctx(userId?: string): Context {
  return { workerCredential: null, db, userId, roles: ['READER'] };
}

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected rejection with extensions.code=${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

let app: { id: string };
let agentId: string;
let admin: { id: string };
let mia: { id: string };
let ada: { id: string };
let anne: { id: string };
let rook: { id: string };
let project: { id: string };

const asWorker = (w: { id: string }, fn: () => Promise<any>): Promise<any> =>
  runAsActor({ workerId: w.id, agentId }, fn);

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Wait', urn: `wait-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 310_000 + n, githubUsername: `wt-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 410_000 + n, githubUsername: `wt-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  agentId = agent.id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `wait-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  const worker = (name: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), heldByUserId: mia.id }, select: { id: true } });
  ada = await worker('Ada');
  anne = await worker('Anne');
  rook = await worker('Rook');
  project = await db.agentTask.create({
    data: { appId: app.id, title: 'Project', createdAt: at('09:00'), ownerWorkerId: ada.id, assigneeWorkerId: rook.id, assignedAt: at('09:00'), status: 'started', startedAt: at('09:00') },
    select: { id: true },
  });
});

type TaskData = Record<string, unknown>;

async function task(data: TaskData) {
  return db.agentTask.create({ data: { appId: app.id, title: 'T', createdAt: at('09:00'), ...data }, select: { id: true } });
}

/**
 * Anne's started task, owned by Ada, on the scenario clock: a child of Rook's project, because every top-level task is a
 * project (agent-task-project-marker-invariants.sql) and a project is already exempt from no-progress (#5915). So the
 * waiting mark is the only exemption in play.
 */
const startedByAnne = (startedAt: string, extra: TaskData = {}) =>
  task({ parentTaskId: project.id, ownerWorkerId: ada.id, assigneeWorkerId: anne.id, assignedAt: at('09:30'), createdAt: at('09:30'), status: 'started', startedAt: at(startedAt), ...extra });

const tick = (t: string) => taskStallTick(db, at(t));
const noProgress = () => db.agentTeamEvent.findMany({ where: { severity: 'alarm', type: STALL_EVENT_TYPE['no-progress'] } });
const availability = () => db.workerAvailability.findUnique({ where: { workerId: anne.id } });

// ── The evaluator (acceptance 1–3, the two named mutants) ──────────────────

describe('#6207 the no-progress rule skips a task waiting on a gate', () => {
  it('(1) a STARTED task with a set mark past the window raises no no-progress alarm and leaves its assignee available', async () => {
    await startedByAnne('09:30', { waitingReason: 'server freeze', waitingUntil: at('18:00') });
    await tick('10:31');
    await tick('12:00');
    await tick('17:59');
    expect(await noProgress()).toEqual([]);
    expect(await availability()).toBeNull();
  });

  it('(1, control) the same task with no mark raises it and marks its assignee', async () => {
    await startedByAnne('09:30');
    await tick('10:31');
    expect(await noProgress()).toHaveLength(1);
    expect(await availability()).toMatchObject({ state: 'unavailable', reason: 'stalled', setBy: 'stall-rule' });
  });

  it('(2) a mark whose end passed, not cleared, restarts the clock from that end (S6): none at end + 59, one at end + 60', async () => {
    const t = await startedByAnne('09:30', { waitingReason: 'merge queue held', waitingUntil: at('12:00') });
    await tick('12:59');
    expect(await noProgress()).toEqual([]);
    await tick('13:00');
    const raised = await noProgress();
    expect(raised).toHaveLength(1);
    expect(raised[0].episodeStart).toEqual(at('12:00'));
    // Treated as not set without a write: the evaluator never clears the row.
    expect(await db.agentTask.findUniqueOrThrow({ where: { id: t.id }, select: { waitingReason: true } })).toEqual({ waitingReason: 'merge queue held' });
  });

  it('(3) a cleared mark restarts the clock from the clear instant', async () => {
    await startedByAnne('09:30', { waitingEndedAt: at('11:00') });
    await tick('11:59');
    expect(await noProgress()).toEqual([]);
    await tick('12:00');
    expect((await noProgress()).map((e) => e.episodeStart)).toEqual([at('11:00')]);
  });

  /** Clears through the mutation at `t` on the scenario clock: the door reads the real clock, so only Date is faked. */
  async function clearAt(t: string, taskRef: string, by: { id: string }) {
    vi.useFakeTimers({ toFake: ['Date'], now: at(t) });
    try {
      await asWorker(by, () => M.clearAgentTaskWaiting({}, { taskRef }, ctx(mia.id)));
    } finally {
      vi.useRealTimers();
    }
  }
  const endedAt = async (id: string) =>
    (await db.agentTask.findUniqueOrThrow({ where: { id }, select: { waitingEndedAt: true } })).waitingEndedAt;

  it("(#6590) someone else's clear after the mark's end does not restart the clock: it still counts from that end", async () => {
    const t = await startedByAnne('09:30', { waitingReason: 'merge queue held', waitingUntil: at('12:00') });
    // Ada owns the task, so she may clear the mark; her call is no activity of the assignee, Anne.
    await clearAt('13:15', t.id, ada);
    expect(await endedAt(t.id)).toEqual(at('12:00'));
    // Counted from the mark's end it is due at 13:00; counted from the clear it would be 14:15.
    await tick('12:59');
    expect(await noProgress()).toEqual([]);
    await tick('13:16');
    expect((await noProgress()).map((e) => e.episodeStart)).toEqual([at('12:00')]);
  });

  it('(#6590, S8) an alarm raised before the late clear stands, and the clear starts no second episode', async () => {
    const t = await startedByAnne('09:30', { waitingReason: 'merge queue held', waitingUntil: at('12:00') });
    await tick('13:00');
    const [raised] = await noProgress();
    expect(raised?.episodeStart).toEqual(at('12:00'));
    await clearAt('13:15', t.id, ada);
    await tick('13:16');
    await tick('14:15');
    const all = await noProgress();
    // Exactly the alarm raised before the clear: one more, on any task, fails here (#6998). The database's unique index
    // already refuses a second one for this task, type and episode start.
    expect(all.map((e) => e.id)).toEqual([raised!.id]);
    expect(await availability()).toMatchObject({ state: 'unavailable', reason: 'stalled' });
  });

  it("(#6590, control) a clear before the mark's end restarts the clock from the clear", async () => {
    const t = await startedByAnne('09:30', { waitingReason: 'merge queue held', waitingUntil: at('12:00') });
    await clearAt('11:30', t.id, ada);
    expect(await endedAt(t.id)).toEqual(at('11:30'));
    await tick('12:29');
    expect(await noProgress()).toEqual([]);
    await tick('12:30');
    expect((await noProgress()).map((e) => e.episodeStart)).toEqual([at('11:30')]);
  });

  it('(1, #6346 BLIND F5/F8) in one tick the marked builder stays matchable while an idle builder with no mark is marked stalled', async () => {
    // Both builders are bound and live, and their Agent lets each hold three open tasks, so holding a started task
    // leaves each room: the stall mark is the only thing that can tell them apart.
    await db.agent.update({ where: { id: agentId }, data: { openTaskLimit: 3 } });
    for (const w of [ada, anne]) {
      await db.worker.update({ where: { id: w.id }, data: { role: 'builder' } });
      await db.session.create({ data: { id: generateId(), appId: app.id, workerId: w.id, agentId, family: 'claude', llmModel: 'claude-sonnet-5-5', startedAt: at('09:00'), updatedAt: at('09:00') } });
    }
    const marked = await startedByAnne('09:30', { waitingReason: 'server freeze', waitingUntil: at('18:00') });
    const idle = await task({ parentTaskId: project.id, ownerWorkerId: anne.id, assigneeWorkerId: ada.id, assignedAt: at('09:30'), createdAt: at('09:30'), status: 'started', startedAt: at('09:30') });
    await tick('10:31');
    // The one alarm is on the idle builder's own task, not the marked one.
    const alarmed = await noProgress();
    expect(alarmed.map((e) => e.taskId)).toEqual([idle.id]);
    expect(alarmed.map((e) => e.taskId)).not.toContain(marked.id);
    expect(await db.workerAvailability.findUnique({ where: { workerId: ada.id } })).toMatchObject({ state: 'unavailable', reason: 'stalled' });
    expect(await availability()).toBeNull();
    // The matcher's own judgement (skipReasonsOf, the reasons a failed match reports): nothing keeps Anne out, and the
    // stall mark alone keeps Ada out.
    const req = parseRequirements({ role: 'builder' });
    const states = await loadWorkerWorkStates(db, app.id, at('10:31'));
    const groups = await loadAppModelGroups(db, app.id);
    const reasons = (id: string) => skipReasonsOf(req, states.find((w) => w.id === id)!, groups, false);
    expect(reasons(anne.id)).toEqual([]);
    expect(reasons(ada.id)).toEqual(['STALLED']);
    // And the dispatch itself: a queued builder task goes to Anne, the marked builder, not to Ada.
    const queued = await db.agentTask.create({ data: { appId: app.id, title: 'Queued', ownerUserId: mia.id, parentTaskId: project.id, createdAt: at('10:00'), requirements: { role: 'builder' } }, select: { id: true } });
    await matchQueuedTasks(db, at('10:31'), { appId: app.id });
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: queued.id }, select: { assigneeWorkerId: true } })).assigneeWorkerId).toBe(anne.id);
  });

  it('(1) only no-progress is excepted: a marked task whose finished child its assignee ignored still raises owner-unreactive', async () => {
    const parent = await startedByAnne('09:30', { waitingReason: 'freeze', waitingUntil: at('18:00') });
    await task({ parentTaskId: parent.id, ownerWorkerId: anne.id, assigneeWorkerId: rook.id, assignedAt: at('09:35'), status: 'finished', startedAt: at('09:40'), finishedAt: at('10:00'), resultOutcome: 'succeeded' });
    await tick('10:21');
    expect(await db.agentTeamEvent.findMany({ where: { severity: 'alarm', type: STALL_EVENT_TYPE['owner-unreactive'] } })).toHaveLength(1);
    expect(await noProgress()).toEqual([]);
  });
});

// ── The door (acceptance 3–5) — real clock ─────────────────────────────────

/** Anne's started task on the real clock, owned by Ada. */
const liveStarted = (extra: TaskData = {}) =>
  db.agentTask.create({
    data: { appId: app.id, title: 'Build', ownerWorkerId: ada.id, assigneeWorkerId: anne.id, assignedAt: new Date(), status: 'started', startedAt: new Date(), ...extra },
    select: { id: true },
  });
const setWait = (taskRef: string, reason: string, until?: Date | null) =>
  M.setAgentTaskWaiting({}, { taskRef, reason, ...(until !== undefined ? { until } : {}) }, ctx(mia.id));
const clearWait = (taskRef: string) => M.clearAgentTaskWaiting({}, { taskRef }, ctx(mia.id));
const waitEvents = (taskId: string) =>
  db.agentTeamEvent.findMany({ where: { taskId, type: { in: ['task.waiting.set', 'task.waiting.cleared'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const row = (id: string) => db.agentTask.findUniqueOrThrow({ where: { id }, select: { waitingReason: true, waitingUntil: true, waitingEndedAt: true, status: true } });

describe('#6207 setAgentTaskWaiting / clearAgentTaskWaiting', () => {
  it('(4) the assignee and an assigner set, renew and clear; each writes one event naming the actor', async () => {
    const t = await liveStarted();
    const until = new Date(Date.now() + 2 * 60 * MINUTE);
    const set = await asWorker(anne, () => setWait(t.id, 'server freeze', until));
    expect(set).toMatchObject({ waitingReason: 'server freeze', waitingUntil: until });
    // An App manager may assign the task, so it renews: reason and end are replaced.
    const later = new Date(Date.now() + 3 * 60 * MINUTE);
    await M.setAgentTaskWaiting({}, { taskRef: t.id, reason: 'merge queue held', until: later }, ctx(admin.id));
    expect(await row(t.id)).toMatchObject({ waitingReason: 'merge queue held', waitingUntil: later, waitingEndedAt: null });
    // The owner (Ada) clears it.
    await asWorker(ada, () => clearWait(t.id));
    const cleared = await row(t.id);
    expect(cleared).toMatchObject({ waitingReason: null, waitingUntil: null });
    expect(cleared.waitingEndedAt).toBeInstanceOf(Date);
    // A clear of an unmarked task is idempotent and writes no event.
    await asWorker(anne, () => clearWait(t.id));
    const events = await waitEvents(t.id);
    expect(events.map((e) => [e.type, e.actorWorkerId, e.actorUserId])).toEqual([
      ['task.waiting.set', anne.id, mia.id],
      ['task.waiting.set', null, admin.id],
      ['task.waiting.cleared', ada.id, mia.id],
    ]);
    // The event never carries the reason text (cor:agt:050:11): only the end time and whether it renewed.
    expect(events[0].payload).toEqual({ until: until.toISOString(), renewed: false });
    expect(events[1].payload).toEqual({ until: later.toISOString(), renewed: true });
    expect(JSON.stringify(events)).not.toContain('freeze');
  });

  it('(4, S7) a worker or person who may not assign the task is refused TASK_NOT_OWNER on set and clear', async () => {
    const t = await liveStarted();
    await expectCode(asWorker(rook, () => setWait(t.id, 'freeze')), 'TASK_NOT_OWNER');
    await expectCode(setWait(t.id, 'freeze'), 'TASK_NOT_OWNER'); // Mia as a person: an App member, not an assigner
    await asWorker(anne, () => setWait(t.id, 'freeze'));
    await expectCode(asWorker(rook, () => clearWait(t.id)), 'TASK_NOT_OWNER');
    await expectCode(clearWait(t.id), 'TASK_NOT_OWNER');
    expect((await row(t.id)).waitingReason).toBe('freeze');
    expect(await waitEvents(t.id)).toHaveLength(1);
  });

  it('(5) an end past the cap or not in the future is refused; omitted means the cap; the cap is per App and read back', async () => {
    const t = await liveStarted();
    await expectCode(asWorker(anne, () => setWait(t.id, 'freeze', new Date(Date.now() + 25 * 60 * MINUTE))), 'BAD_USER_INPUT');
    await expectCode(asWorker(anne, () => setWait(t.id, 'freeze', new Date(Date.now() - MINUTE))), 'BAD_USER_INPUT');
    await expectCode(asWorker(anne, () => setWait(t.id, '   ')), 'BAD_USER_INPUT');
    const before = Date.now();
    await asWorker(anne, () => setWait(t.id, 'freeze'));
    const until = (await row(t.id)).waitingUntil as Date;
    expect(until.getTime()).toBeGreaterThanOrEqual(before + 1440 * MINUTE);
    expect(until.getTime()).toBeLessThanOrEqual(Date.now() + 1440 * MINUTE);

    const schedule = await M.setAgentTaskStallSchedule({}, { appRef: app.id, input: { waitingMaxMinutes: 30 } }, ctx(admin.id));
    expect(schedule.waitingMaxMinutes).toBe(30);
    expect((await Q.agentTaskStallSchedule({}, { appRef: app.id }, ctx(admin.id))).waitingMaxMinutes).toBe(30);
    await expectCode(asWorker(anne, () => setWait(t.id, 'freeze', new Date(Date.now() + 60 * MINUTE))), 'BAD_USER_INPUT');
    await expectCode(M.setAgentTaskStallSchedule({}, { appRef: app.id, input: { waitingMaxMinutes: 0 } }, ctx(admin.id)), 'BAD_USER_INPUT');
    const back = await M.setAgentTaskStallSchedule({}, { appRef: app.id, input: { waitingMaxMinutes: null } }, ctx(admin.id));
    expect(back.waitingMaxMinutes).toBe(1440);
  });

  it('(5) a pending, finished or cancelled task cannot be marked', async () => {
    const pending = await db.agentTask.create({ data: { appId: app.id, title: 'P', ownerWorkerId: ada.id, assigneeWorkerId: anne.id, assignedAt: new Date() }, select: { id: true } });
    await expectCode(asWorker(anne, () => setWait(pending.id, 'freeze')), 'TASK_INVALID_TRANSITION');
    const finished = await liveStarted({ status: 'finished', finishedAt: new Date(), resultOutcome: 'succeeded' });
    await expectCode(asWorker(anne, () => setWait(finished.id, 'freeze')), 'TASK_ENDED');
    const cancelled = await liveStarted({ status: 'cancelled', cancelledAt: new Date() });
    await expectCode(asWorker(anne, () => setWait(cancelled.id, 'freeze')), 'TASK_ENDED');
  });

  it('(3) finishing, cancelling, reassigning or handing back clears the mark in the same transaction', async () => {
    const ends: [string, (id: string) => Promise<unknown>][] = [
      ['finish', (id) => asWorker(anne, () => M.finishAgentTask({}, { taskRef: id, result: { outcome: 'succeeded' } }, ctx(mia.id)))],
      ['cancel', (id) => M.cancelAgentTask({}, { taskRef: id }, ctx(admin.id))],
      ['reassign', (id) => M.reassignAgentTask({}, { taskRef: id, assignee: { worker: rook.id } }, ctx(admin.id))],
      ['hand back', (id) => asWorker(anne, () => M.handBackAgentTask({}, { taskRef: id, reason: { code: 'CANNOT_DO' } }, ctx(mia.id)))],
    ];
    const expected: Record<string, [string, string | null, string]> = {
      finish: ['finished', anne.id, mia.id],
      cancel: ['cancelled', null, admin.id],
      reassign: ['reassigned', null, admin.id],
      'hand back': ['handed-back', anne.id, mia.id],
    };
    for (const [name, end] of ends) {
      const t = await liveStarted();
      await asWorker(anne, () => setWait(t.id, 'freeze'));
      const before = Date.now();
      await end(t.id);
      const after = await row(t.id);
      expect({ name, reason: after.waitingReason, until: after.waitingUntil }).toEqual({ name, reason: null, until: null });
      expect(after.waitingEndedAt, name).toBeInstanceOf(Date);
      expect((after.waitingEndedAt as Date).getTime(), name).toBeGreaterThanOrEqual(before - 1000);
      // #6346 BLIND F3: one clear event, naming the lifecycle write's actor and cause, in that write's transaction.
      const cleared = (await waitEvents(t.id)).filter((e) => e.type === 'task.waiting.cleared');
      const [cause, workerId, userId] = expected[name]!;
      expect(cleared.map((e) => [name, e.payload, e.actorWorkerId, e.actorUserId])).toEqual([[name, { cause }, workerId, userId]]);
    }
  });

  it("(#6590) a lifecycle write after the mark's end stores that end, not its own instant", async () => {
    const ends: [string, (id: string) => Promise<unknown>][] = [
      ['finish', (id) => asWorker(anne, () => M.finishAgentTask({}, { taskRef: id, result: { outcome: 'succeeded' } }, ctx(mia.id)))],
      ['cancel', (id) => M.cancelAgentTask({}, { taskRef: id }, ctx(admin.id))],
      ['reassign', (id) => M.reassignAgentTask({}, { taskRef: id, assignee: { worker: rook.id } }, ctx(admin.id))],
      ['hand back', (id) => asWorker(anne, () => M.handBackAgentTask({}, { taskRef: id, reason: { code: 'CANNOT_DO' } }, ctx(mia.id)))],
      ['reject', (id) => asWorker(anne, () => M.rejectAgentTask({}, { taskRef: id, reason: { code: 'CANNOT_DO' } }, ctx(mia.id)))],
      // #5910: the platform finishes the marked parent when its only child finishes.
      ['finish-with-child', async (id) => {
        await db.agentTask.update({ where: { id }, data: { finishWithChild: true } });
        const child = await task({ parentTaskId: id, ownerWorkerId: anne.id, assigneeWorkerId: rook.id, assignedAt: at('09:30'), status: 'started', startedAt: at('09:30') });
        await asWorker(rook, () => M.finishAgentTask({}, { taskRef: child.id, result: { outcome: 'succeeded' } }, ctx(mia.id)));
      }],
    ];
    for (const [name, end] of ends) {
      const passed = new Date(Date.now() - 30 * MINUTE);
      const t = await liveStarted({ waitingReason: 'freeze', waitingUntil: passed });
      await end(t.id);
      expect({ name, ...(await row(t.id)) }).toMatchObject({ name, waitingReason: null, waitingUntil: null, waitingEndedAt: passed });
    }
  });

  it('(3, #6346 BLIND F3) a lifecycle write that is refused leaves the mark set and records no clear event', async () => {
    const t = await liveStarted();
    await asWorker(anne, () => setWait(t.id, 'freeze'));
    // Rook may not finish Anne's task: the whole write rolls back, the mark with it.
    await expectCode(asWorker(rook, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id))), 'TASK_NOT_ASSIGNEE');
    expect(await row(t.id)).toMatchObject({ waitingReason: 'freeze', status: 'started', waitingEndedAt: null });
    expect((await waitEvents(t.id)).map((e) => e.type)).toEqual(['task.waiting.set']);
  });

  it('(3, #6346 BLIND F7) a failure at commit, after the state write and the clear event, rolls both back', async () => {
    const t = await liveStarted();
    await asWorker(anne, () => setWait(t.id, 'freeze'));
    // A deferred constraint trigger on THIS task's finishing update refuses at COMMIT. It first looks for the clear event:
    // seen, it raises "clear seen", so the event was written before the commit and is visible to the finish's
    // transaction. A clear committed in a transaction of its own would then survive the rollback and fail the event
    // assertion below; one written after the finish would not be seen, and the message would not match.
    try {
      await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_6346_refuse_at_commit() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = '${t.id}' AND NEW.status = 'finished' THEN
            IF EXISTS (SELECT 1 FROM agent_team_events WHERE task_id = NEW.id AND type = 'task.waiting.cleared') THEN
              RAISE EXCEPTION 'test_6346 refused at commit, clear seen';
            END IF;
            RAISE EXCEPTION 'test_6346 refused at commit, no clear';
          END IF;
          RETURN NEW;
        END; $$ LANGUAGE plpgsql`);
      await db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER test_6346_refuse_at_commit AFTER UPDATE ON agent_tasks
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_6346_refuse_at_commit()`);
      await expect(asWorker(anne, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id)))).rejects.toThrow(/test_6346 refused at commit, clear seen/);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_6346_refuse_at_commit ON agent_tasks');
      await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_6346_refuse_at_commit()');
    }
    expect(await row(t.id)).toMatchObject({ waitingReason: 'freeze', status: 'started', waitingEndedAt: null });
    expect((await waitEvents(t.id)).map((e) => e.type)).toEqual(['task.waiting.set']);
    expect(await db.agentTeamEvent.count({ where: { taskId: t.id, type: 'task.finished' } })).toBe(0);
  });

  it('(3, #6346 BLIND F3) a clear through the mutation records cause `cleared`', async () => {
    const t = await liveStarted();
    await asWorker(anne, () => setWait(t.id, 'freeze'));
    await asWorker(anne, () => clearWait(t.id));
    expect((await waitEvents(t.id)).map((e) => [e.type, e.payload])).toEqual([
      ['task.waiting.set', expect.anything()],
      ['task.waiting.cleared', { cause: 'cleared' }],
    ]);
  });

  it('(#6346 BLIND F4) a reason holding a NUL is refused BAD_USER_INPUT, and the mark and its events are unchanged', async () => {
    const t = await liveStarted();
    await asWorker(anne, () => setWait(t.id, 'freeze'));
    const before = await row(t.id);
    await expectCode(asWorker(anne, () => setWait(t.id, 'freeze\u0000gate')), 'BAD_USER_INPUT');
    await expectCode(asWorker(anne, () => setWait(t.id, 'lone \ud800 surrogate')), 'BAD_USER_INPUT');
    expect(await row(t.id)).toEqual(before);
    expect(await waitEvents(t.id)).toHaveLength(1);
  });

  it('(6) the database refuses a mark on a task that is not started, and a mark with no end', async () => {
    await expect(task({ ownerWorkerId: ada.id, waitingReason: 'freeze', waitingUntil: at('18:00') })).rejects.toThrow(/chk_agent_tasks_waiting_mark/);
    await expect(startedByAnne('09:30', { waitingReason: 'freeze' })).rejects.toThrow(/chk_agent_tasks_waiting_mark/);
    await expect(startedByAnne('09:30', { waitingReason: '', waitingUntil: at('18:00') })).rejects.toThrow(/chk_agent_tasks_waiting_mark/);
  });
});

describe('#6207 the migration', () => {
  const file = (rel: string) => readFileSync(new URL(`../../../../../prisma/${rel}`, import.meta.url), 'utf8');

  it('(6) carries the invariants file with both CHECKs NOT VALID, adds only nullable columns, and touches no other constraint', () => {
    const migration = file('migrations/20261211160000_agent_task_waiting_mark/migration.sql');
    const source = file('agent-task-waiting-invariants.sql');
    // #6346 BLIND F1: the same text as post-push, each CHECK added NOT VALID (no scan under a lock that blocks writes).
    expect(migration).toContain(source.replace(/(ADD CONSTRAINT chk_[a-z_]+ CHECK \([\s\S]*?\n\));/g, '$1 NOT VALID;'));
    expect(migration.match(/ADD CONSTRAINT/g)).toHaveLength(2);
    expect(migration.match(/\) NOT VALID;/g)).toHaveLength(2);
    const statements = migration.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
    expect(statements).not.toMatch(/chk_agent_task_stall_schedule_range|worker_availability|agent_team_events|alarm_schedule|model_family/);
    const adds = migration.match(/ADD COLUMN[^;]*;/g) ?? [];
    expect(adds).toHaveLength(4);
    for (const a of adds) expect(a).not.toMatch(/NOT NULL|DEFAULT/);
    expect(migration).not.toMatch(/\bUPDATE\s+"?agent_tasks/);
    expect(file('post-push.sql')).toContain('\\ir agent-task-waiting-invariants.sql');
  });

  it('(6) a separate migration validates both CHECKs, alone', () => {
    const validate = file('migrations/20261211160100_agent_task_waiting_mark_validate/migration.sql');
    expect(validate.split('\n').filter((l) => l.trim() && !l.startsWith('--'))).toEqual([
      'ALTER TABLE "agent_tasks" VALIDATE CONSTRAINT "chk_agent_tasks_waiting_mark";',
      'ALTER TABLE "agent_task_stall_schedule" VALIDATE CONSTRAINT "chk_agent_task_stall_schedule_waiting_max";',
    ]);
  });
});
