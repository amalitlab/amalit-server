import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * #9338 (cor:agt:060:06, Holger QAOA: a setting for each team, off unless turned on) — the optional wait before a queued task
 * goes up a model tier. While a task is inside its App's `escalationWaitMinutes` (counted from the couldn't-be-assigned
 * alarm's own clock, stop holds not counted), the queue pass skips a free worker of a higher tier whenever a worker of a lower
 * sufficient tier could take the task and is merely busy; with no such worker it goes up at once. 0 or unset is today.
 *
 * Cast: Baloo (opus, high) is free, Liam (sonnet, mid) is busy unless a test says otherwise; tasks are queued at 10:00.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { anchorNow, lockStopFence } from '../../lib/stopSignals/state.js';
import { setStopSignal } from '../../lib/stopSignals/lifecycle.js';
import { matchQueuedTasks, matchTaskNow } from '../../../proj/lib/agentTasks/matcher.js';

const M = resolvers.Mutation as any;

const DAY = '2026-10-31';
const at = (hhmm: string): Date => new Date(`${DAY}T${hhmm}:00Z`);
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';

const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let app: { id: string };
let agentId: string;
let mia: { id: string };
let baloo: { id: string };
let liam: { id: string };
let rook: { id: string };
let kit: { id: string };
let anne: { id: string };
let admin: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Tier', urn: `tier-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 800_000 + n, githubUsername: `tr-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 900_000 + n, githubUsername: `tr-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `tier-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  const worker = (name: string, role: string) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), role, heldByUserId: mia.id }, select: { id: true } });
  baloo = await worker('Baloo', 'reviewer');
  liam = await worker('Liam', 'reviewer');
  rook = await worker('Rook', 'reviewer');
  kit = await worker('Kit', 'reviewer');
  anne = await worker('Anne', 'engineer');
});

afterEach(() => {
  delete process.env.DISABLE_TASK_MATCHER;
});

async function bind(w: { id: string }, family: string, llmModel: string | null, t: Date = at('11:00')) {
  return db.session.create({
    data: { id: generateId(), appId: app.id, workerId: w.id, agentId, family, llmModel, startedAt: t, updatedAt: t },
    select: { id: true },
  });
}

function queued(requirements: Prisma.InputJsonObject | null, extra: Record<string, unknown> = {}) {
  return db.agentTask.create({
    data: { appId: app.id, title: 'Review', ownerUserId: mia.id, createdAt: at('10:00'), ...(requirements ? { requirements } : {}), ...extra },
    select: { id: true, appId: true, requirements: true, closeSessionWhenDone: true, createdByWorkerId: true },
  });
}

async function lastAssigned(w: { id: string }, t: string) {
  await db.agentTeamEvent.create({
    data: { appId: app.id, type: 'task.assigned', subjectWorkerId: w.id, createdAt: at(t), payload: { assignee: { workerId: w.id } } },
  });
}

const busy = (w: { id: string }) =>
  db.agentTask.create({ data: { appId: app.id, title: 'Busy', ownerUserId: mia.id, assigneeWorkerId: w.id, assignedAt: at('10:30'), createdAt: at('10:30') } });
const assigneeOf = async (taskId: string) =>
  (await db.agentTask.findUniqueOrThrow({ where: { id: taskId }, select: { assigneeWorkerId: true } })).assigneeWorkerId;
const run = () => matchQueuedTasks(db, at('11:01'), { appId: app.id });


const wait = (escalationWaitMinutes: number | null, extra: Record<string, number | null> = {}) =>
  db.agentTaskStallSchedule.upsert({
    where: { appId: app.id }, create: { appId: app.id, escalationWaitMinutes, ...extra }, update: { escalationWaitMinutes, ...extra },
  });
const pass = (hhmm: string) => matchQueuedTasks(db, at(hhmm), { appId: app.id });
const outcomes = () => db.agentMatchOutcome.findMany({ where: { appId: app.id } });

async function cast() {
  await bind(baloo, 'claude', OPUS, at('09:00'));
  await bind(liam, 'claude', SONNET, at('09:00'));
  return busy(liam);
}

describe('#9338 the wait in the queue pass', () => {
  it('wait 10, busy mid, free high: still queued at 9 minutes, assigned to high at the first pass at or after 10', async () => {
    await cast();
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:09')).toEqual([]);
    expect(await assigneeOf(t.id)).toBeNull();
    expect(await pass('10:10')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('the busy mid worker frees up at 5 minutes: it gets the task, not high', async () => {
    const held = await cast();
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:04')).toEqual([]);
    await db.agentTask.delete({ where: { id: held.id } });
    expect(await pass('10:05')).toEqual([{ taskId: t.id, workerId: liam.id, family: 'claude' }]);
  });

  it('with no minimum the cheapest known tier is still waited for', async () => {
    await cast();
    await wait(10);
    const t = await queued({ role: 'reviewer' });
    expect(await pass('10:03')).toEqual([]);
    expect(await pass('10:10')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('no worker of a lower sufficient tier could take it: high gets it at once', async () => {
    await cast();
    await wait(10);
    const excluded = await queued({ role: 'reviewer', minTier: 'mid', excludeWorkerIds: [liam.id] });
    expect(await pass('10:01')).toEqual([{ taskId: excluded.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a lower worker of another role, or of an unknown tier, or too low for the minimum, is not waited for', async () => {
    await bind(baloo, 'claude', OPUS, at('09:00'));
    await bind(anne, 'claude', SONNET, at('09:00'));
    await busy(anne);
    await bind(kit, 'claude', 'claude-mystery-9', at('09:00'));
    await busy(kit);
    await bind(rook, 'claude', HAIKU, at('09:00'));
    await busy(rook);
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:01')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a mid worker marked unavailable is not waited for', async () => {
    await cast();
    await db.workerAvailability.create({ data: { workerId: liam.id, state: 'unavailable', reason: 'other', setAt: at('09:30'), setBy: 'app-manager', setByUserId: mia.id } });
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:01')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a busy mid worker a stop signal covers is not waited for', async () => {
    await cast();
    await wait(10);
    const now = at('10:01');
    await db.$transaction(async (tx) => {
      await lockStopFence(tx, app.id, 'exclusive');
      await setStopSignal(tx, { appId: app.id, level: 'pause', scope: 'team', targetWorkerId: liam.id, targetHostRegistrationId: null, until: new Date(now.getTime() + 60_000), by: { userId: mia.id, actor: { userId: mia.id, workerId: null, agentId: null } } }, now);
    });
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:01')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a busy mid worker whose family is unavailable is not waited for', async () => {
    await bind(baloo, 'claude', OPUS, at('09:00'));
    await bind(liam, 'glm', SONNET, at('09:00'));
    await busy(liam);
    await db.modelFamilyAvailability.create({ data: { appId: app.id, family: 'glm', state: 'unavailable', reason: 'stalled', setAt: at('09:30'), setByUserId: mia.id } });
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:01')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a busy mid worker waiting on its session to end is not waited for', async () => {
    const held = await cast();
    const session = await db.session.findFirstOrThrow({ where: { workerId: liam.id }, select: { id: true } });
    await db.taskSessionEndRequest.create({
      data: { id: generateId(), appId: app.id, taskId: held.id, workerId: liam.id, sessionId: session.id, eventId: generateId(), requestedAt: at('09:50'), dueAt: at('10:50') },
    });
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:01')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a busy mid worker outside the task\'s team is not waited for', async () => {
    await cast();
    await db.worker.update({ where: { id: liam.id }, data: { reportsToWorkerId: anne.id } });
    await wait(10);
    const outside = await queued({ role: 'reviewer', minTier: 'mid', teamWorkerId: baloo.id });
    expect(await pass('10:01')).toEqual([{ taskId: outside.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a later queued task the free high worker may take is not held up behind the waiting one', async () => {
    await cast();
    await wait(10);
    const waiting = await queued({ role: 'reviewer', minTier: 'mid' });
    const later = await queued({ role: 'reviewer', minTier: 'high' }, { createdAt: at('10:02') });
    expect(await pass('10:03')).toEqual([{ taskId: later.id, workerId: baloo.id, family: 'claude' }]);
    expect(await assigneeOf(waiting.id)).toBeNull();
  });

  it('a worker given a task earlier in the same pass counts as busy', async () => {
    await bind(rook, 'claude', HAIKU, at('09:00'));
    await bind(baloo, 'claude', OPUS, at('09:00'));
    await wait(10);
    const first = await queued({ role: 'reviewer', minTier: 'low' });
    const second = await queued({ role: 'reviewer', minTier: 'low' }, { createdAt: at('10:01') });
    expect(await pass('10:02')).toEqual([{ taskId: first.id, workerId: rook.id, family: 'claude' }]);
    expect(await assigneeOf(second.id)).toBeNull();
    expect(await pass('10:11')).toEqual([{ taskId: second.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a waiting task records no match outcome (no NOBODY_FREE)', async () => {
    await cast();
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    await pass('10:05');
    expect(await outcomes()).toEqual([]);
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id }, select: { matchFailedAt: true } })).matchFailedAt).toBeNull();
  });

  for (const w of [0, null] as const) {
    it(`wait ${w} is today: assigned to high at once`, async () => {
      await cast();
      await wait(w);
      const t = await queued({ role: 'reviewer', minTier: 'mid' });
      expect(await pass('10:01')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
    });
  }

  it('no schedule row at all is today', async () => {
    await cast();
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:01')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('the wait counts from the task\'s latest queue entry, not its creation', async () => {
    await cast();
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    await db.agentTeamEvent.create({ data: { appId: app.id, taskId: t.id, type: 'assignment.queued', createdAt: at('10:30'), payload: {} } });
    expect(await pass('10:39')).toEqual([]);
    expect(await pass('10:40')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a stop hold of 5 minutes during a wait of 10 moves its end by the same 5 minutes as the alarm\'s', async () => {
    await cast();
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    await db.agentTaskStopHold.create({ data: { id: generateId(), appId: app.id, taskId: t.id, startedAt: at('10:02'), endedAt: at('10:07') } });
    expect(await pass('10:14')).toEqual([]);
    expect(await pass('10:15')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a row that breaks the bound anyway is limited on read: wait 10 beside an alarm window of 8 ends at 6, before the alarm', async () => {
    await cast();
    await wait(10, { assignmentMinutes: 8 });
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:05')).toEqual([]);
    expect(await pass('10:06')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('an alarm window of 2 or less leaves no wait at all', async () => {
    await cast();
    await wait(10, { assignmentMinutes: 2 });
    const t = await queued({ role: 'reviewer', minTier: 'mid' });
    expect(await pass('10:00')).toEqual([{ taskId: t.id, workerId: baloo.id, family: 'claude' }]);
  });

  it('a match asked for at creation never waits', async () => {
    await cast();
    await wait(10);
    const t = await queued({ role: 'reviewer', minTier: 'mid' }, { matchPending: true });
    await matchTaskNow(db, t.id, at('10:01'));
    expect(await assigneeOf(t.id)).toBe(baloo.id);
  });
});

describe('#9338 the setter', () => {
  const set = (input: Record<string, number | null>, who: { id: string } = admin) =>
    M.setAgentTaskStallSchedule({}, { appRef: app.id, input }, ctx(who.id));
  const refused = (p: Promise<unknown>, code: string) =>
    expect(p).rejects.toMatchObject({ extensions: { code } });

  it('sets, reads back and clears the wait; unset reads 0', async () => {
    expect((await set({ noProgressMinutes: 90 })).escalationWaitMinutes).toBe(0);
    expect((await set({ escalationWaitMinutes: 10 })).escalationWaitMinutes).toBe(10);
    expect((await set({ noProgressMinutes: 45 })).escalationWaitMinutes).toBe(10);
    expect((await set({ escalationWaitMinutes: 0 })).escalationWaitMinutes).toBe(0);
    await set({ escalationWaitMinutes: 12 });
    expect((await set({ escalationWaitMinutes: null })).escalationWaitMinutes).toBe(0);
  });

  it('refuses a whole-number-out-of-range wait, and one the alarm window leaves no room for', async () => {
    await refused(set({ escalationWaitMinutes: -1 }), 'BAD_USER_INPUT');
    await refused(set({ escalationWaitMinutes: 1.5 }), 'BAD_USER_INPUT');
    await refused(set({ escalationWaitMinutes: 10_081 }), 'BAD_USER_INPUT');
    await refused(set({ escalationWaitMinutes: 29 }), 'BAD_USER_INPUT'); // default alarm window 30: at most 28
    expect((await set({ escalationWaitMinutes: 28 })).escalationWaitMinutes).toBe(28);
  });

  it('refuses whichever of the two values the edit changes', async () => {
    await set({ assignmentMinutes: 20, escalationWaitMinutes: 18 });
    await refused(set({ assignmentMinutes: 19 }), 'BAD_USER_INPUT'); // shortening the alarm window under the stored wait
    await refused(set({ escalationWaitMinutes: 19 }), 'BAD_USER_INPUT');
    expect((await set({ assignmentMinutes: 12, escalationWaitMinutes: 10 })).assignmentMinutes).toBe(12); // both together, judged as the row they leave
    const row = await db.agentTaskStallSchedule.findUniqueOrThrow({ where: { appId: app.id } });
    expect([row.assignmentMinutes, row.escalationWaitMinutes]).toEqual([12, 10]);
  });

  it('only whoever manages the App sets it; anyone else gets today\'s refusal and nothing is written', async () => {
    await refused(set({ escalationWaitMinutes: 5 }, mia), 'APP_MANAGER_REQUIRED');
    expect(await db.agentTaskStallSchedule.findUnique({ where: { appId: app.id } })).toBeNull();
  });

  it('the database refuses a wait outside 0 to 10080', async () => {
    await expect(db.agentTaskStallSchedule.create({ data: { appId: app.id, escalationWaitMinutes: -1 } })).rejects.toThrow();
    await expect(db.agentTaskStallSchedule.create({ data: { appId: app.id, escalationWaitMinutes: 10_081 } })).rejects.toThrow();
  });
});
