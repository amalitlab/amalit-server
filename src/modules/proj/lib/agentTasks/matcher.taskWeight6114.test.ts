import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
/**
 * #6114 (slice 2 of #6106): the weight expression, a task's own weight and a worker's own lower limit, end to end. Draft
 * rule (Proposed, unminted): hrn:node:hadronmemory.com:hadron-dev-team-shared:spec-drafts:agt:task-weight-and-worker-limit.
 *
 * What these pin, each refusal and each withheld read by name:
 *   - the matcher (both sites: `loadWorkerWorkStates` and `stillFreeAs`) sums the expression's weights and applies the
 *     lesser of the Agent's and the worker's limit (S2, S4, S5);
 *   - `Agent.weightExpression`: written and read back only by whoever manages the Agent; a text reading properties is
 *     refused (QWX A);
 *   - `setAgentTaskWeight`: the current assignee only, never the owner, the App's manager or another worker; refused on
 *     an ended task; a change of assignee returns it to 1 (Petra's ruling as PM, Proposed);
 *   - `setWorkerOpenTaskLimit`: the App's manager only; lower-only (BAD_USER_INPUT above the Agent's);
 *   - the load preview: per-task basis and inputs for the App's task readers, the expression text only for the Agent's
 *     manager, never a task's properties.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { Client } from 'pg';
import { hashAppKey, resolveCredentialContextWithStatus } from '../../../auth/middleware/auth.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { __matcherTesting, loadWorkerWorkStates, matchQueuedTasks } from './matcher.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const AgentType = (resolvers as any).Agent;

const DAY = '2026-12-01';
const at = (hhmm: string): Date => new Date(`${DAY}T${hhmm}:00Z`);
const GITHUB = 'https://github.com/acme/app/issues/7';
/** S2: a task whose source names the tracker counts 3, any other 1. */
const TRACKER_EXPR = JSON.stringify({ or: [{ and: [{ in: ['github.com/acme', { var: 'task.source' }] }, 3] }, 1] });
/** The task's own weight is its weight. */
const OWN_WEIGHT_EXPR = JSON.stringify({ var: 'task.weight' });

const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let org: { id: string };
let admin: { id: string };
let mia: { id: string };
let app: { id: string };
let agentId: string;
let baloo: { id: string };
let liam: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Weight', urn: `weight-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 810_000 + n, githubUsername: `tw-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 910_000 + n, githubUsername: `tw-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `weight-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  baloo = await worker('Baloo');
  liam = await worker('Liam');
});

function worker(name: string) {
  return db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), role: 'reviewer', heldByUserId: mia.id },
    select: { id: true },
  });
}
const bind = (w: { id: string }) =>
  db.session.create({ data: { id: generateId(), appId: app.id, workerId: w.id, agentId, family: 'claude', llmModel: 'claude-sonnet-5-5', startedAt: at('11:00'), updatedAt: at('11:00') } });
const queued = () =>
  db.agentTask.create({
    data: { appId: app.id, title: 'Review', ownerUserId: mia.id, createdAt: at('10:00'), requirements: { role: 'reviewer' } },
    select: { id: true, appId: true, requirements: true, closeSessionWhenDone: true, createdByWorkerId: true },
  });
/** An open task the worker holds; the owner is Mia (a person). */
const holds = (w: { id: string }, extra: Record<string, unknown> = {}) =>
  db.agentTask.create({
    data: { appId: app.id, title: 'Held', ownerUserId: mia.id, assigneeWorkerId: w.id, assignedAt: at('10:30'), createdAt: at('10:30'), status: 'pending', ...extra },
  });
const setAgent = (data: Record<string, unknown>) => db.agent.update({ where: { id: agentId }, data });
const stateOf = async (w: { id: string }) => (await loadWorkerWorkStates(db, app.id, at('11:01'), { bySession: true })).find((x) => x.id === w.id)!;
const assigneeOf = async (id: string) => (await db.agentTask.findUniqueOrThrow({ where: { id }, select: { assigneeWorkerId: true } })).assigneeWorkerId;
const weightOf = async (id: string) => (await db.agentTask.findUniqueOrThrow({ where: { id }, select: { weightHundredths: true } })).weightHundredths;
const asWorker = <T>(w: { id: string }, fn: () => Promise<T>) => runAsActor({ workerId: w.id, agentId }, fn);
const code = (code: string) => ({ extensions: { code } });

describe('the expression in the matcher (S2): both sites sum its weights', () => {
  it('limit 2: one tracker task counts 3, so no room; without the expression it counts 1, so room', async () => {
    await setAgent({ openTaskLimit: 2, weightExpression: TRACKER_EXPR });
    await bind(baloo);
    await holds(baloo, { source: GITHUB });
    expect(await stateOf(baloo)).toMatchObject({ openTaskCount: 1, openTaskLoadHundredths: 300, free: false });
    const task = await queued();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    await setAgent({ weightExpression: null });
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 100, free: true });
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('assigned');
  });
  it('stillFreeAs reads the task weight under the lock, not the pass snapshot', async () => {
    await setAgent({ weightExpression: OWN_WEIGHT_EXPR });
    await bind(baloo);
    const held = await holds(baloo, { weightHundredths: 50 });
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 50, free: true });
    const task = await queued();
    await db.agentTask.update({ where: { id: held.id }, data: { weightHundredths: 100 } });
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    await db.agentTask.update({ where: { id: held.id }, data: { weightHundredths: 50 } });
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('assigned');
  });
  it("an expression reading task.openChildren counts a PENDING task's open children too (review P2: only then)", async () => {
    // Without such an expression only a started task's children are read (slice 1's reading, #7101's op budget).
    await setAgent({ openTaskLimit: 2, weightExpression: JSON.stringify({ or: [{ and: [{ '>': [{ var: 'task.openChildren' }, 0] }, 0.5] }, 1] }) });
    await bind(baloo);
    const parent = await holds(baloo);
    await db.agentTask.create({ data: { appId: app.id, title: 'Child', ownerUserId: mia.id, parentTaskId: parent.id, createdAt: at('10:40') } });
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 50 });
    const task = await queued();
    await setAgent({ openTaskLimit: 1 });
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('assigned');
  });
  it('a stored expression that no longer parses weighs every task 1 (fail closed)', async () => {
    await setAgent({ weightExpression: '{"var":"task.properties.weight"}', waitingTaskWeightHundredths: 10 });
    await bind(baloo);
    await holds(baloo, { properties: { weight: 0.1 } });
    expect(await stateOf(baloo)).toMatchObject({ openTaskLoadHundredths: 100, free: false });
  });
});

describe('the match preview weighs a task it gives out as the real batch does (blind review P2)', () => {
  // The preview weighs each new task from the create's own prepared source and references (matchPreview `holding`); the
  // real batch weighs the stored rows. A reference must count the same on both sides, or the preview names a pick the
  // batch never makes.
  it('limit 4, a referenced tracker URL counts 3: a batch of three gives the worker two, and the preview says the same', async () => {
    await setAgent({ openTaskLimit: 4, weightExpression: JSON.stringify({ or: [{ and: [{ in: [GITHUB, { var: 'task.referenceUrls' }] }, 3] }, 1] }) });
    await bind(baloo);
    const one = { references: [{ kind: 'URL', target: GITHUB }] };
    const tasks = [one, one, one];
    const preview = await Q.previewAgentTaskMatch({}, { appRef: app.id, tasks }, ctx(admin.id));
    const previewed = preview.items.map((i: { pick: { workerId: string } | null }) => i.pick?.workerId ?? null);
    const real = await M.createAgentTasks({}, { appRef: app.id, tasks: tasks.map((t) => ({ task: { title: 'Seat', match: true, ...t } })) }, ctx(admin.id));
    expect(real.map((t: { assigneeWorkerId: string | null }) => t.assigneeWorkerId)).toEqual([baloo.id, baloo.id, null]);
    expect(previewed).toEqual([baloo.id, baloo.id, null]);
    expect(await stateOf(baloo)).toMatchObject({ openTaskCount: 2, openTaskLoadHundredths: 600 });
  });
});

describe("Agent.weightExpression: whoever manages the Agent writes it and reads it back", () => {
  it('a valid text is stored as sent; null clears it; a blank text clears it', async () => {
    await M.updateAgent({}, { ref: agentId, weightExpression: TRACKER_EXPR }, ctx(admin.id));
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId } })).weightExpression).toBe(TRACKER_EXPR);
    await M.updateAgent({}, { ref: agentId, weightExpression: null }, ctx(admin.id));
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId } })).weightExpression).toBeNull();
    await M.updateAgent({}, { ref: agentId, weightExpression: TRACKER_EXPR }, ctx(admin.id));
    await M.updateAgent({}, { ref: agentId, weightExpression: '  ' }, ctx(admin.id));
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId } })).weightExpression).toBeNull();
  });
  it('createAgent takes it too', async () => {
    const a = await M.createAgent({}, { orgRef: org.id, name: 'Weighted', weightExpression: OWN_WEIGHT_EXPR }, ctx(admin.id));
    expect((await db.agent.findUniqueOrThrow({ where: { id: a.id } })).weightExpression).toBe(OWN_WEIGHT_EXPR);
  });
  it('refuses a text that reads properties, a clock, or is not JSONLogic (BAD_USER_INPUT), storing nothing', async () => {
    for (const bad of ['{"var":"task.properties.complexity"}', '{"<":[{"var":"now()"},1]}', '{"if":[true,2,1]}', 'nope', JSON.stringify({ '+': [1, 'x'.repeat(2001)] })]) {
      await expect(M.updateAgent({}, { ref: agentId, weightExpression: bad }, ctx(admin.id))).rejects.toMatchObject(code('BAD_USER_INPUT'));
      await expect(M.createAgent({}, { orgRef: org.id, name: 'Bad', weightExpression: bad }, ctx(admin.id))).rejects.toMatchObject(code('BAD_USER_INPUT'));
    }
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId } })).weightExpression).toBeNull();
  });
  it('the database refuses a text over 2,000 characters whatever the writer', async () => {
    await expect(setAgent({ weightExpression: 'x'.repeat(2001) })).rejects.toThrow(/chk_agents_weight_expression_length/);
  });
  it('a participant of the App who does not manage the Agent cannot write it', async () => {
    await expect(M.updateAgent({}, { ref: agentId, weightExpression: TRACKER_EXPR }, ctx(mia.id))).rejects.toBeTruthy();
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId } })).weightExpression).toBeNull();
  });
  it('reads back the text to the manager only; null for a reader who does not manage it, a PUBLIC Agent included', async () => {
    await setAgent({ weightExpression: TRACKER_EXPR, visibility: 'PUBLIC' });
    const row = await db.agent.findUniqueOrThrow({ where: { id: agentId } });
    expect(await AgentType.weightExpression(row, {}, ctx(admin.id))).toBe(TRACKER_EXPR);
    expect(await AgentType.weightExpression(row, {}, ctx(mia.id))).toBeNull();
    expect(await AgentType.weightExpression(row, {}, ctx(undefined))).toBeNull();
    // Security review P3: a worker session's credential cannot write it (updateAgent is not on its surface), nor read it.
    const asWorkerCredential = { ...ctx(admin.id), workerCredential: { id: generateId(), sessionId: generateId(), workerId: baloo.id } };
    expect(await AgentType.weightExpression(row, {}, asWorkerCredential)).toBeNull();
    // a parent read with a narrower select is re-read, never taken as readable
    expect(await AgentType.weightExpression({ id: agentId }, {}, ctx(mia.id))).toBeNull();
    expect(await AgentType.weightExpression({ id: agentId }, {}, ctx(admin.id))).toBe(TRACKER_EXPR);
  });
});

describe('setAgentTaskWeight: the current assignee only, on its own open task (S3)', () => {
  it('the assignee sets it; AgentTask.weight reads it', async () => {
    const t = await holds(baloo);
    const r = await asWorker(baloo, () => M.setAgentTaskWeight({}, { taskRef: t.id, weight: 2.5 }, ctx(mia.id)));
    expect(await weightOf(t.id)).toBe(250);
    expect((resolvers as any).AgentTask.weight(r)).toBe(2.5);
  });
  it('refuses the owner, the App manager and another worker: TASK_NOT_ASSIGNEE, nothing written', async () => {
    const t = await holds(baloo);
    await expect(M.setAgentTaskWeight({}, { taskRef: t.id, weight: 0.5 }, ctx(mia.id))).rejects.toMatchObject(code('TASK_NOT_ASSIGNEE'));
    await expect(M.setAgentTaskWeight({}, { taskRef: t.id, weight: 0.5 }, ctx(admin.id))).rejects.toMatchObject(code('TASK_NOT_ASSIGNEE'));
    await expect(asWorker(liam, () => M.setAgentTaskWeight({}, { taskRef: t.id, weight: 0.5 }, ctx(mia.id)))).rejects.toMatchObject(code('TASK_NOT_ASSIGNEE'));
    // the sender: a worker that created the task for Baloo
    const sent = await holds(baloo, { createdByWorkerId: liam.id, ownerWorkerId: liam.id, ownerUserId: null });
    await expect(asWorker(liam, () => M.setAgentTaskWeight({}, { taskRef: sent.id, weight: 0.5 }, ctx(mia.id)))).rejects.toMatchObject(code('TASK_NOT_ASSIGNEE'));
    expect(await weightOf(t.id)).toBe(100);
    expect(await weightOf(sent.id)).toBe(100);
  });
  it('a stranger gets the missing-task answer', async () => {
    const t = await holds(baloo);
    const stranger = await db.user.create({ data: { githubId: 1_700_000 + Math.floor(Math.random() * 1e6), githubUsername: `tw-stranger-${generateId()}`, roles: ['READER'] } });
    await expect(M.setAgentTaskWeight({}, { taskRef: t.id, weight: 0.5 }, ctx(stranger.id))).rejects.toMatchObject(code('TASK_NOT_FOUND'));
  });
  it('refuses a finished or cancelled task: TASK_ENDED', async () => {
    const done = await holds(baloo, { status: 'finished', startedAt: at('10:40'), finishedAt: at('10:50'), resultOutcome: 'done' });
    const gone = await holds(baloo, { status: 'cancelled', cancelledAt: at('10:50') });
    for (const t of [done, gone]) {
      await expect(asWorker(baloo, () => M.setAgentTaskWeight({}, { taskRef: t.id, weight: 0.5 }, ctx(mia.id)))).rejects.toMatchObject(code('TASK_ENDED'));
    }
  });
  it('refuses a weight out of range or finer than a hundredth: BAD_USER_INPUT', async () => {
    const t = await holds(baloo);
    for (const weight of [0, 0.05, 100.5, 1.234, -1]) {
      await expect(asWorker(baloo, () => M.setAgentTaskWeight({}, { taskRef: t.id, weight }, ctx(mia.id)))).rejects.toMatchObject(code('BAD_USER_INPUT'));
    }
    expect(await weightOf(t.id)).toBe(100);
  });
  it('the database holds the range whatever the writer', async () => {
    const t = await holds(baloo);
    await expect(db.agentTask.update({ where: { id: t.id }, data: { weightHundredths: 9 } })).rejects.toThrow(/chk_agent_tasks_weight_hundredths/);
    await expect(db.agentTask.update({ where: { id: t.id }, data: { weightHundredths: 10_001 } })).rejects.toThrow(/chk_agent_tasks_weight_hundredths/);
  });
});

describe('a change of assignee returns the weight to 1 (the build answer to the draft open point)', () => {
  it('reassignment by an assigner', async () => {
    const t = await holds(baloo);
    await asWorker(baloo, () => M.setAgentTaskWeight({}, { taskRef: t.id, weight: 4 }, ctx(mia.id)));
    await M.reassignAgentTask({}, { taskRef: t.id, assignee: { worker: liam.id } }, ctx(mia.id));
    expect(await assigneeOf(t.id)).toBe(liam.id);
    expect(await weightOf(t.id)).toBe(100);
  });
  it('a hand-back clears the assignee and the weight with it', async () => {
    const t = await holds(baloo, { status: 'started', startedAt: at('10:40') });
    await asWorker(baloo, () => M.setAgentTaskWeight({}, { taskRef: t.id, weight: 4 }, ctx(mia.id)));
    expect(await weightOf(t.id)).toBe(400);
    await asWorker(baloo, () => M.handBackAgentTask({}, { taskRef: t.id, reason: { code: 'OUT_OF_SCOPE', text: 'not mine' } }, ctx(mia.id)));
    expect(await weightOf(t.id)).toBe(100);
  });
  it('any writer of the assignee columns, in the database; a write that keeps the assignee keeps the weight', async () => {
    const t = await holds(baloo, { weightHundredths: 300 });
    await db.agentTask.update({ where: { id: t.id }, data: { title: 'Renamed', assigneeWorkerId: baloo.id } });
    expect(await weightOf(t.id)).toBe(300);
    await db.agentTask.update({ where: { id: t.id }, data: { assigneeWorkerId: liam.id } });
    expect(await weightOf(t.id)).toBe(100);
  });
});

describe('setWorkerOpenTaskLimit: the App manager lowers a worker limit (S4, S5)', () => {
  const set = (c: Context, openTaskLimit: number | null, w = baloo) => M.setWorkerOpenTaskLimit({}, { input: { worker: w.id, openTaskLimit } }, c);
  it('limit 5, worker set to 2: room below 2 only; the other worker keeps 5', async () => {
    await setAgent({ openTaskLimit: 5 });
    expect(await set(ctx(admin.id), 2)).toMatchObject({ workerOpenTaskLimit: 2, agentOpenTaskLimit: 5, openTaskLimit: 2 });
    await bind(baloo);
    await bind(liam);
    await holds(baloo);
    await holds(baloo);
    await holds(liam);
    await holds(liam);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLimit: 2, agentOpenTaskLimit: 5, workerOpenTaskLimit: 2, free: false });
    expect(await stateOf(liam)).toMatchObject({ openTaskLimit: 5, workerOpenTaskLimit: null, free: true });
    const task = await queued();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
    await matchQueuedTasks(db, at('11:01'), { appId: app.id });
    expect(await assigneeOf(task.id)).toBe(liam.id);
  });
  it('judges the committed row: a clear that waits on a concurrent set is applied, not dropped (security review P2)', async () => {
    await setAgent({ openTaskLimit: 5 });
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('UPDATE workers SET open_task_limit = 2 WHERE id = $1', [baloo.id]);
      let settled = false;
      const clearing = set(ctx(admin.id), null).finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false); // waits on the worker row
      await other.query('COMMIT');
      expect(await clearing).toMatchObject({ workerOpenTaskLimit: null, openTaskLimit: 5 });
    } finally {
      await other.end();
    }
    expect((await db.worker.findUniqueOrThrow({ where: { id: baloo.id }, select: { openTaskLimit: true } })).openTaskLimit).toBeNull();
  });
  it('a value above the Agent limit is BAD_USER_INPUT; equal is allowed; null clears', async () => {
    await setAgent({ openTaskLimit: 5 });
    await expect(set(ctx(admin.id), 6)).rejects.toMatchObject(code('BAD_USER_INPUT'));
    expect(await set(ctx(admin.id), 5)).toMatchObject({ workerOpenTaskLimit: 5, openTaskLimit: 5 });
    expect(await set(ctx(admin.id), null)).toMatchObject({ workerOpenTaskLimit: null, openTaskLimit: 5 });
    for (const bad of [0, 101, 1.5]) await expect(set(ctx(admin.id), bad)).rejects.toMatchObject(code('BAD_USER_INPUT'));
    await expect(M.setWorkerOpenTaskLimit({}, { input: { worker: baloo.id } }, ctx(admin.id))).rejects.toMatchObject(code('BAD_USER_INPUT'));
  });
  it('lowering the Agent later does not rewrite the worker: the lesser applies (S5)', async () => {
    await setAgent({ openTaskLimit: 5 });
    await set(ctx(admin.id), 3);
    await M.updateAgent({}, { ref: agentId, openTaskLimit: 1 }, ctx(admin.id));
    expect((await db.worker.findUniqueOrThrow({ where: { id: baloo.id } })).openTaskLimit).toBe(3);
    await bind(baloo);
    await holds(baloo);
    expect(await stateOf(baloo)).toMatchObject({ openTaskLimit: 1, agentOpenTaskLimit: 1, workerOpenTaskLimit: 3, free: false });
    const task = await queued();
    expect(await __matcherTesting.tryAssign(db, task, baloo.id, 'claude', at('11:01'), {})).toBe('worker-not-free');
  });
  it('a participant who does not manage the App is refused; a stranger gets the missing-worker answer; nothing written', async () => {
    await setAgent({ openTaskLimit: 5 });
    await expect(set(ctx(mia.id), 2)).rejects.toMatchObject(code('WORKER_OPEN_TASK_LIMIT_NOT_PERMITTED'));
    const stranger = await db.user.create({ data: { githubId: 1_600_000 + Math.floor(Math.random() * 1e6), githubUsername: `tw-s-${generateId()}`, roles: ['READER'] } });
    await expect(set(ctx(stranger.id), 2)).rejects.toMatchObject(code('WORKER_NOT_FOUND'));
    // the worker itself, through its session and without an instruction
    await expect(asWorker(baloo, () => set(ctx(mia.id), 1))).rejects.toMatchObject(code('WORKER_OPEN_TASK_LIMIT_NOT_PERMITTED'));
    expect((await db.worker.findUniqueOrThrow({ where: { id: baloo.id } })).openTaskLimit).toBeNull();
  });
  it('a retired worker is refused WORKER_RETIRED', async () => {
    await setAgent({ openTaskLimit: 5 });
    await db.worker.update({ where: { id: baloo.id }, data: { retiredAt: at('09:00') } });
    await expect(set(ctx(admin.id), 2)).rejects.toMatchObject(code('WORKER_RETIRED'));
  });
  it('Worker.openTaskLimit is working state: the App manager reads it', async () => {
    await setAgent({ openTaskLimit: 5 });
    await set(ctx(admin.id), 2);
    const row = await db.worker.findUniqueOrThrow({ where: { id: baloo.id } });
    expect(await (resolvers as any).Worker.openTaskLimit(row, {}, ctx(admin.id))).toBe(2);
  });
  it('the database holds 1..100', async () => {
    await expect(db.worker.update({ where: { id: baloo.id }, data: { openTaskLimit: 0 } })).rejects.toThrow(/chk_workers_open_task_limit/);
    await expect(db.worker.update({ where: { id: baloo.id }, data: { openTaskLimit: 101 } })).rejects.toThrow(/chk_workers_open_task_limit/);
  });
});

describe('the load preview: inputs for task readers, the text for the Agent manager only (S6)', () => {
  async function loaded() {
    await setAgent({ openTaskLimit: 5, weightExpression: TRACKER_EXPR });
    await bind(baloo);
    await holds(baloo, { source: GITHUB, properties: { secretWeight: 0.1 } });
    await holds(baloo, { source: null });
    await M.setWorkerOpenTaskLimit({}, { input: { worker: baloo.id, openTaskLimit: 4 } }, ctx(admin.id));
  }
  it('a team member sees the total, each task basis, result and inputs, never the expression text or properties', async () => {
    await loaded();
    const r = await Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, ctx(mia.id));
    expect(r).toMatchObject({ load: 4, openTaskCount: 2, openTaskLimit: 4, agentOpenTaskLimit: 5, workerOpenTaskLimit: 4, hasWeightExpression: true, weightExpression: null, hasRoom: false });
    const rows = r.tasks.map((t: any) => ({ basis: t.basis, weight: t.weight, result: t.expressionResult, inputs: t.inputs, why: t.fallbackReason, own: t.taskWeight }));
    expect(rows).toEqual(expect.arrayContaining([
      { basis: 'EXPRESSION', weight: 3, result: 3, inputs: [{ name: 'task.source', value: JSON.stringify(GITHUB) }], why: null, own: 1 },
      { basis: 'FALLBACK', weight: 1, result: null, inputs: [{ name: 'task.source', value: 'null' }], why: 'missing input task.source', own: 1 },
    ]));
    expect(JSON.stringify(r)).not.toContain('secretWeight');
    expect(JSON.stringify(r)).not.toContain('github.com/acme"'); // the expression text (its needle) is not echoed
  });
  it('the Agent manager also reads the expression text', async () => {
    await loaded();
    const r = await Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, ctx(admin.id));
    expect(r.weightExpression).toBe(TRACKER_EXPR);
  });
  it("the App's own key reads the load and inputs but never the text", async () => {
    await loaded();
    const raw = `hdr_app_${generateId()}`;
    await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) } });
    const { auth } = await resolveCredentialContextWithStatus({ headers: { authorization: `Bearer ${raw}` } } as unknown as Request, db);
    const r = await Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, { db, ...auth } as Context);
    expect(r).toMatchObject({ load: 4, hasWeightExpression: true, weightExpression: null });
  });
  it('a non-participant reads nothing: not the total, not a weight', async () => {
    await loaded();
    const stranger = await db.user.create({ data: { githubId: 1_800_000 + Math.floor(Math.random() * 1e6), githubUsername: `tw-x-${generateId()}`, roles: ['READER'] } });
    await expect(Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, ctx(stranger.id))).rejects.toMatchObject(code('APP_NOT_FOUND'));
  });
  it('without an expression the preview reads as slice 1 did, with basis and the task weight', async () => {
    await bind(baloo);
    await holds(baloo, { weightHundredths: 700 });
    const r = await Q.teamWorkerLoad({}, { appRef: app.id, workerRef: baloo.id }, ctx(mia.id));
    expect(r).toMatchObject({ load: 1, hasWeightExpression: false, weightExpression: null, workerOpenTaskLimit: null });
    expect(r.tasks[0]).toMatchObject({ basis: 'DEFAULT', weight: 1, taskWeight: 7, inputs: [], reason: 'pending' });
  });
});
