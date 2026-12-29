/**
 * #9339: the `assignment.matched` event records, in an optional payload field, the worker whose create call was ANSWERED with the
 * match (`answeredWorkerId`): only the create-time attempt (`matchTaskNow` with no claim, and the batch in-tx variant) answers a
 * caller. The recovery sweep and the periodic matcher answer no one, so they leave it out. It is a marker on the event, not a
 * delivery row: a delivered row would move the worker's wake floor (dueWakes.ts, `last`).
 */
import { beforeEach, afterEach, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import { recoverInterruptedMatches, matchQueuedTasks, matchTaskNow, matchTaskNowInTx } from '../../../proj/lib/agentTasks/matcher.js';

const M = resolvers.Mutation as any;
const T0 = new Date('2026-11-04T12:00:00.000Z');
const BOUND = 300 * 1000;
let app: any, user: any, agent: any, creator: any, assignee: any;

beforeEach(async () => {
  await cleanDb(db);
  process.env.DISABLE_TASK_MATCHER = 'true';
  const n = generateId();
  user = await db.user.create({ data: { handle: `om-${n}` } });
  const org = await db.organization.create({ data: { name: 'Owner match', urn: `om-${n}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Team' }, { db, userId: user.id, roles: ['READER'] });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Match', urn: `${org.urn}:app` } });
  creator = await worker('Creator', 'planner');
  assignee = await worker('Reviewer', 'reviewer');
});
afterEach(() => { delete process.env.DISABLE_TASK_MATCHER; });

async function worker(name: string, role: string) {
  const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), role } });
  await db.session.create({ data: { id: generateId(), appId: app.id, workerId: w.id, agentId: agent.id, role, family: 'claude', llmModel: 'claude-sonnet-5-5', startedAt: T0, updatedAt: T0 } });
  return w;
}
/** A task the creator worker owns and made, waiting for the matcher; `reserved` = made with match now. */
const queued = (reserved: boolean, extra: Record<string, unknown> = {}) =>
  db.agentTask.create({
    data: { appId: app.id, title: 'Queued', ownerWorkerId: creator.id, createdByWorkerId: creator.id, status: 'pending', matchPending: reserved, createdAt: T0, requirements: { role: 'reviewer' }, ...extra },
  });
const matchedPayload = async (taskId: string) => (await db.agentTeamEvent.findFirstOrThrow({ where: { taskId, type: 'assignment.matched' } })).payload as Record<string, unknown>;

it('a create path names the worker whose call it answers, beside the assignee (not the task\'s creator by inference)', async () => {
  const t = await queued(true);
  expect(await matchTaskNow(db, t.id, new Date(), { answeredWorkerId: creator.id })).toBeNull();
  expect(await matchedPayload(t.id)).toMatchObject({ assignee: { workerId: assignee.id }, answeredWorkerId: creator.id });
});

it('it names the CALLER, who need not be the owner: a task owned by one worker and created by another names the caller', async () => {
  const other = await worker('Other', 'planner');
  const t = await queued(true, { ownerWorkerId: other.id });
  await matchTaskNow(db, t.id, new Date(), { answeredWorkerId: creator.id });
  expect(await matchedPayload(t.id)).toMatchObject({ answeredWorkerId: creator.id });
});

it('a match-now attempt that no create call asked for names no one, whoever created the task (a re-match, a retry by another actor)', async () => {
  const t = await queued(true);
  await matchTaskNow(db, t.id, new Date());
  expect(await matchedPayload(t.id)).not.toHaveProperty('answeredWorkerId');
});

it('the batch create-time attempt (in a transaction) names the caller too', async () => {
  const t = await queued(true);
  const out = await db.$transaction((tx) => matchTaskNowInTx(tx, t.id, new Date(), new Set(), new Set([assignee.id]), { answeredWorkerId: creator.id }));
  expect('workerId' in out).toBe(true);
  expect(await matchedPayload(t.id)).toMatchObject({ answeredWorkerId: creator.id });
});

it('the in-transaction attempt without a caller names no one', async () => {
  const t = await queued(true);
  await db.$transaction((tx) => matchTaskNowInTx(tx, t.id, new Date(), new Set(), new Set([assignee.id])));
  expect(await matchedPayload(t.id)).not.toHaveProperty('answeredWorkerId');
});

it('createAgentTask by a person with match now: no worker was answered, so no field', async () => {
  const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'By a person', match: true, requirements: { role: 'reviewer' } } }, { db, userId: user.id, roles: ['READER'] });
  expect(await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ assigneeWorkerId: assignee.id });
  expect(await matchedPayload(t.id)).not.toHaveProperty('answeredWorkerId');
});

it('the recovery sweep answers no create call: no field', async () => {
  const t = await queued(true);
  expect(await recoverInterruptedMatches(db, new Date(T0.getTime() + BOUND))).toBe(1);
  expect(await matchedPayload(t.id)).not.toHaveProperty('answeredWorkerId');
});

it('the periodic matcher (a task queued without match now) answers no create call: no field', async () => {
  const t = await queued(false);
  expect((await matchQueuedTasks(db, new Date(T0.getTime() + BOUND), { appId: app.id })).map((m) => m.taskId)).toEqual([t.id]);
  expect(await matchedPayload(t.id)).not.toHaveProperty('answeredWorkerId');
});

// The resolvers' own wiring: which worker a create path names. Driven as a worker session would (the actor bound to the request).
const asWorker = <T>(workerId: string, fn: () => Promise<T>) => runAsActor({ workerId, agentId: agent.id, userId: user.id }, fn);
const callerCtx = () => ({ db, userId: user.id, roles: ['READER'] });
const item = (extra: Record<string, unknown> = {}) => ({ task: { title: 'Seat', source: 'https://example.test/seat', match: true, requirements: { role: 'reviewer' }, ...extra } });
const payloadsOf = async (ids: string[]) => Promise.all(ids.map((id) => matchedPayload(id)));

it('createAgentTask by a worker with match now: the event names that worker (the caller)', async () => {
  const t = (await asWorker(creator.id, () => M.createAgentTask({}, { input: { appRef: app.id, title: 'By a worker', match: true, requirements: { role: 'reviewer' } } }, callerCtx()))) as { id: string };
  expect((await db.agentTask.findUniqueOrThrow({ where: { id: t.id } })).assigneeWorkerId).toBe(assignee.id);
  expect(await matchedPayload(t.id)).toMatchObject({ answeredWorkerId: creator.id });
});

it('createAgentTasks by a worker (the ordinary batch, one attempt per task after the commit): each event names the caller', async () => {
  await worker('Second', 'reviewer');
  const made = (await asWorker(creator.id, () => M.createAgentTasks({}, { appRef: app.id, tasks: [item(), item()] }, callerCtx()))) as Array<{ id: string }>;
  expect(made).toHaveLength(2);
  for (const p of await payloadsOf(made.map((t: { id: string }) => t.id))) expect(p).toMatchObject({ answeredWorkerId: creator.id });
});

it('createAgentTasks by a worker with distinctAssignees (matched in one transaction): each event names the caller', async () => {
  await worker('Second', 'reviewer');
  const made = (await asWorker(creator.id, () => M.createAgentTasks({}, { appRef: app.id, tasks: [item(), item()], distinctAssignees: true }, callerCtx()))) as Array<{ id: string }>;
  expect(made).toHaveLength(2);
  for (const p of await payloadsOf(made.map((t: { id: string }) => t.id))) expect(p).toMatchObject({ answeredWorkerId: creator.id });
});

it('createAgentTasks by a person, both batch paths: no field', async () => {
  await worker('Second', 'reviewer'); await worker('Third', 'reviewer'); await worker('Fourth', 'reviewer');
  for (const distinctAssignees of [undefined, true]) {
    const made = (await M.createAgentTasks({}, { appRef: app.id, tasks: [item()], distinctAssignees }, callerCtx())) as Array<{ id: string }>;
    expect(made).toHaveLength(1);
    for (const p of await payloadsOf(made.map((t: { id: string }) => t.id))) expect(p).not.toHaveProperty('answeredWorkerId');
  }
});
