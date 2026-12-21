import { WORKER_SIGNATURE_DEFAULTS } from '../../../../modules/platform/lib/workerSignature.js';
/** #6054: assignee rejection parks the task and records its reason. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { resolvers, type Context } from './resolvers.js';
import { pendingTaskWakes, recordUndeliverableTaskWakes } from '../../../../modules/proj/lib/agentTasks/taskWakes.js';
import { typeDefs } from './typeDefs.js';
import { MAX_OWNER_WALK_DEPTH } from '../../../../modules/proj/api/graphql/schema/resolvers.agentTask.js';
import { settleTeamEventHorizon, useTeamEventHorizonTimeout } from '../../../../shared/test/teamEventHorizon.js';

// The change-feed test waits on the instance-wide event horizon, so no known long transaction may run beside this file.
useTeamEventHorizonTimeout();

const M = resolvers.Mutation as any;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected rejection with extensions.code=${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

let teamAgent: { id: string };
let app: { id: string };
let mia: { id: string };
let anne: { id: string };
let liam: { id: string };
let rook: { id: string };

const asWorker = <T>(w: { id: string }, fn: () => Promise<T>): Promise<T> => runAsActor({ workerId: w.id, agentId: teamAgent.id }, fn);
const events = (taskId: string) => db.agentTeamEvent.findMany({ where: { taskId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const row = (id: string) => db.agentTask.findUniqueOrThrow({ where: { id } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'HandBack', urn: `hb-${n}.example` } });
  const admin = await db.user.create({ data: { githubId: 2_651_000 + n, githubUsername: `hb-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 2_652_000 + n, githubUsername: `hb-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  teamAgent = { id: (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id };
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `hb-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  const worker = (name: string) =>
    db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: mia.id },
      select: { id: true },
    });
  anne = await worker('Anne');
  liam = await worker('Liam');
  rook = await worker('Rook');
});

/** A task owned by Mia, assigned to Anne; started unless `start: false`. */
async function anneTask(opts: { start?: boolean } = {}) {
  const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Fix the widget', assignee: { worker: anne.id } } }, ctx(mia.id));
  if (opts.start !== false) await asWorker(anne, () => M.startAgentTask({}, { taskRef: t.id }, ctx(mia.id)));
  return t as { id: string };
}

/** Bind `w` in a live session of `family`, driven now, so the event-driven matcher sees it free for work. */
async function bind(w: { id: string }, family = 'codex') {
  const now = new Date();
  await db.session.create({ data: { id: generateId(), appId: app.id, workerId: w.id, agentId: teamAgent.id, family, startedAt: now, updatedAt: now } });
}

/** The comparable state of a task row plus its events: what "nothing changed" means. */
async function snapshot(id: string) {
  const { updatedAt: _u, ...r } = await row(id);
  return { r, ev: (await events(id)).map((e) => e.id) };
}

describe('#6054 reject task', () => {
  it.each([{ state: 'pending', start: false }, { state: 'started', start: true }])('parks a $state task without queueing, preserving the reason in one event', async ({ start }) => {
    const t = await anneTask({ start });
    const before = (await events(t.id)).length;
    const result = await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'CANNOT_DO', text: 'Missing permission' } }, ctx(mia.id)));
    expect(result).toMatchObject({ status: 'backlog', assigneeWorkerId: null, assigneeUserId: null, startedAt: null });
    const fresh = (await events(t.id)).slice(before);
    expect(fresh.map(e => e.type)).not.toContain('assignment.queued');
    expect(fresh.filter(e => e.type === 'task.rejected').map(e => e.payload)).toEqual([{ code: 'cannot_do' }]);
  });
  it('keeps existing requirements without excluding the rejecting worker', async () => {
    const t = await anneTask();
    await db.agentTask.update({ where: { id: t.id }, data: { requirements: { role: 'engineer', excludeWorkerIds: [rook.id] } } });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'CANNOT_DO' } }, ctx(mia.id)));
    expect((await row(t.id)).requirements).toEqual({ role: 'engineer', excludeWorkerIds: [rook.id] });
  });

  it('refuses another worker and leaves the task untouched', async () => {
    const t = await anneTask({ start: false });
    const before = await snapshot(t.id);
    await expectCode(asWorker(rook, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_NOT_ASSIGNEE');
    expect(await snapshot(t.id)).toEqual(before);
  });
  it('wakes the worker owner with the reason', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Review', owner: { worker: liam.id }, assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED', text: 'Not ready' } }, ctx(mia.id)));
    const wakes = await pendingTaskWakes(db, [liam.id, rook.id], new Date());
    expect(wakes.get(liam.id)).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: t.id, event: 'REJECTED', rejectionCode: 'refused' })]));
    expect(JSON.stringify(wakes.get(liam.id))).not.toContain('Not ready');
    expect(wakes.get(rook.id) ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ taskId: t.id, event: 'REJECTED' })]));
  });

  it('refuses an unknown task without writing', async () => {
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: '01a00000000070008000000000000000', reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_NOT_FOUND');
  });
  it('rejects invalid reason before changing the task', async () => {
    const t = await anneTask({ start: false });
    const before = await snapshot(t.id);
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'BAD' } }, ctx(mia.id))), 'BAD_USER_INPUT');
    expect(await snapshot(t.id)).toEqual(before);
  });

  it('rejects a legacy task whose creator worker was removed', async () => {
    const t = await anneTask({ start: false });
    const missing = generateId();
    // Legacy rows may retain a no-FK creator stamp; make that state within this private test database.
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('ALTER TABLE agent_tasks DISABLE TRIGGER worker_reference_fence_1162');
      await tx.agentTask.update({ where: { id: t.id }, data: { createdByWorkerId: missing } });
      await tx.$executeRawUnsafe('ALTER TABLE agent_tasks ENABLE TRIGGER worker_reference_fence_1162');
    });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    expect((await row(t.id)).status).toBe('backlog');
    expect((await events(t.id)).filter(e => e.type === 'task.rejected')).toHaveLength(1);
  });

  it('clears and records an active waiting mark when rejecting', async () => {
    const t = await anneTask();
    await asWorker(anne, () => M.setAgentTaskWaiting({}, { taskRef: t.id, reason: 'Waiting on a gate' }, ctx(mia.id)));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const after = await row(t.id);
    expect(after).toMatchObject({ status: 'backlog', waitingReason: null, waitingUntil: null });
    expect(after.waitingEndedAt).toBeInstanceOf(Date);
    expect((await events(t.id)).filter(e => e.type === 'task.waiting.cleared').map(e => e.payload)).toEqual([{ cause: 'rejected' }]);
  });

  it('does not wake the rejecting worker even when it owns the task', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Self-owned', owner: { worker: anne.id }, assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    expect((await events(t.id)).filter(e => e.type === 'task.rejected')).toHaveLength(1);
    const wakes = await pendingTaskWakes(db, [anne.id], new Date());
    expect((wakes.get(anne.id) ?? []).filter(e => e.taskId === t.id && e.event === 'REJECTED')).toHaveLength(0);
  });

  it('records a dormant rejection recipient on its pending delivery exactly once', async () => {
    const old = new Date(Date.now() - 100 * 86_400_000);
    await db.session.create({ data: { id: generateId(), appId: app.id, userId: mia.id, workerId: liam.id, agentId: teamAgent.id, startedAt: old, updatedAt: old, endedAt: old } });
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Dormant owner', owner: { worker: liam.id }, assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const e = await db.agentTeamEvent.findFirstOrThrow({ where: { taskId: t.id, type: 'task.rejected' } });
    const key = { workerId: liam.id, eventId: e.id, chainIndex: 0 };
    expect(await db.workerDeliveryTaskEvent.findUniqueOrThrow({ where: { workerId_eventId_chainIndex: key } })).toMatchObject({ deliveredAt: null, undeliverableAt: null });
    expect(await recordUndeliverableTaskWakes(db, new Date())).toBe(1);
    const delivery = await db.workerDeliveryTaskEvent.findUniqueOrThrow({ where: { workerId_eventId_chainIndex: key } });
    expect(delivery.undeliverableAt).toBeInstanceOf(Date);
    expect(delivery.undeliverableReason).toBe('dormant');
    expect(await recordUndeliverableTaskWakes(db, new Date(Date.now() + 60_000))).toBe(0);
  });

  it.each(['', '   '])('stores rejection text %j as null',, async (text) => {
    const t = await anneTask({ start: false });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED', text } }, ctx(mia.id)));
    expect((await row(t.id)).rejectionReasonText).toBeNull();
  });
  it('refuses rejection text longer than 2000 characters without writing', async () => {
    const t = await anneTask({ start: false });
    const before = await snapshot(t.id);
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED', text: 'x'.repeat(2001) } }, ctx(mia.id))), 'BAD_USER_INPUT');
    expect(await snapshot(t.id)).toEqual(before);
  });

  it('wakes the child owner separately from the root owner', async () => {
    const root = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Root', owner: { worker: rook.id } } }, ctx(mia.id));
    const child = await db.agentTask.create({ data: { appId: app.id, parentTaskId: root.id, title: 'Child', ownerWorkerId: liam.id, assigneeWorkerId: anne.id, assignedAt: new Date() } });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: child.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const wakes = await pendingTaskWakes(db, [liam.id, rook.id], new Date());
    for (const w of [liam, rook]) expect((wakes.get(w.id) ?? []).filter(e => e.taskId === child.id && e.event === 'REJECTED')).toHaveLength(1);
  });

  it('wakes a worker creator separately from the person owner and root owner', async () => {
    const root = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Root', owner: { worker: rook.id } } }, ctx(mia.id));
    const child = await db.agentTask.create({ data: { appId: app.id, parentTaskId: root.id, title: 'Child', ownerUserId: mia.id, createdByWorkerId: liam.id, assigneeWorkerId: anne.id, assignedAt: new Date() } });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: child.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const wakes = await pendingTaskWakes(db, [liam.id, rook.id], new Date());
    for (const w of [liam, rook]) expect((wakes.get(w.id) ?? []).filter(e => e.taskId === child.id && e.event === 'REJECTED')).toHaveLength(1);
  });

  it('seals and deduplicates creator, owner, and root owner across later changes', async () => {
    const root = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Root', owner: { worker: rook.id }, assignee: { worker: liam.id } } }, ctx(mia.id));
    const child = await asWorker<{ id: string }>(liam, () => M.createAgentTask({}, { input: { appRef: app.id, parentTaskRef: root.id, title: 'Child', assignee: { worker: anne.id } } }, ctx(mia.id)));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: child.id, reason: { code: 'DUPLICATE', text: 'Already done' } }, ctx(mia.id)));
    await db.agentTask.update({ where: { id: root.id }, data: { ownerWorkerId: anne.id } });
    const wakes = await pendingTaskWakes(db, [liam.id, rook.id, anne.id], new Date());
    for (const w of [liam, rook]) expect((wakes.get(w.id) ?? []).filter(e => e.taskId === child.id && e.event === 'REJECTED')).toHaveLength(1);
    expect((wakes.get(anne.id) ?? []).filter(e => e.taskId === child.id && e.event === 'REJECTED')).toHaveLength(0);
  });

  it('only one of finish and reject succeeds', async () => {
    const t = await anneTask();
    const outcomes = await Promise.allSettled([
      asWorker(anne, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id))),
      asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id))),
    ]);
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect((await events(t.id)).filter(e => e.type === 'task.finished' || e.type === 'task.rejected')).toHaveLength(1);
    // #6577: the loser says why. A finish wins and the reject meets an ended task; a reject wins and the finish meets a task with no assignee.
    const [finish, reject] = outcomes;
    if (finish.status === 'fulfilled') expect((reject as PromiseRejectedResult).reason.extensions?.code).toBe('TASK_ENDED');
    else expect(finish.reason.extensions?.code).toBe('TASK_NOT_ASSIGNEE');
  });
  it('exposes the operation and wake reason through GraphQL', () => {
    expect(typeDefs).toMatch(/rejectAgentTask\(taskRef: ID!, reason: AgentTaskHandBackInput!\): AgentTask!/);
    expect(typeDefs).toMatch(/rejectionCode: String/);
    expect(typeDefs).not.toMatch(/rejectionText: String/);
  });

  it('rejects through the GraphQL door', async () => {
    const t = await anneTask({ start: false });
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    await server.start();
    try {
      const res = await asWorker(anne, () => server.executeOperation({ query: `mutation($t: ID!, $r: AgentTaskHandBackInput!) { rejectAgentTask(taskRef: $t, reason: $r) { id status queued assignee { kind } } }`, variables: { t: t.id, r: { code: 'REFUSED', text: 'Not ready' } } }, { contextValue: ctx(mia.id) }));
      if (res.body.kind !== 'single') throw new Error('expected single result');
      expect(res.body.singleResult.errors).toBeUndefined();
      expect(res.body.singleResult.data?.rejectAgentTask).toMatchObject({ id: t.id, status: 'BACKLOG', queued: false, assignee: null });
    } finally { await server.stop(); }
  });

  it('lets a person assignee reject their task', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Person task', assignee: { user: mia.id } } }, ctx(mia.id));
    const result = await M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'OUT_OF_SCOPE' } }, ctx(mia.id));
    expect(result).toMatchObject({ status: 'backlog', assigneeUserId: null });
  });
  it('refuses an ended task for its assignee', async () => {
    const t = await anneTask();
    await asWorker(anne, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id)));
    const before = await snapshot(t.id);
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_ENDED');
    expect(await snapshot(t.id)).toEqual(before);
  });

  it('records a person-owned rejection without waking a worker', async () => {
    const t = await anneTask({ start: false });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED', text: 'Not ready' } }, ctx(mia.id)));
    const rejected = (await events(t.id)).filter(e => e.type === 'task.rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].payload).toMatchObject({ code: 'refused' });
    const wakes = await pendingTaskWakes(db, [anne.id, liam.id, rook.id], new Date());
    for (const w of [anne, liam, rook]) expect((wakes.get(w.id) ?? []).filter(e => e.event === 'REJECTED' && e.taskId === t.id)).toHaveLength(0);
  });

  it('keeps the rejected task parked while the freed worker can match other work', async () => {
    const queued = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Other work' } }, ctx(mia.id));
    const rejected = await anneTask({ start: false });
    await bind(anne);
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: rejected.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    expect(await row(rejected.id)).toMatchObject({ status: 'backlog', assigneeWorkerId: null });
    expect(await row(queued.id)).toMatchObject({ status: 'pending', assigneeWorkerId: anne.id });
  });

  it('leaves open children and their ownership untouched', async () => {
    const t = await anneTask();
    const child = await asWorker<{ id: string }>(anne, () => M.createAgentTask({}, { input: { appRef: app.id, parentTaskRef: t.id, title: 'Child', assignee: { worker: rook.id } } }, ctx(mia.id)));
    const before = await row(child.id);
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'OUT_OF_SCOPE' } }, ctx(mia.id)));
    expect(await row(child.id)).toEqual(before);
  });

  it.each(['reject', 'finish'] as const)('when %s queues on the row lock first, only that move succeeds and the other is refused with its own code', async (firstMove) => {
    const t = await anneTask();
    const { pid, release, holder } = await holdTaskRow(t.id);
    const reject = () => asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const finish = () => asWorker(anne, () => M.finishAgentTask({}, { taskRef: t.id, result: { outcome: 'succeeded' } }, ctx(mia.id)));
    try {
      const first = firstMove === 'reject' ? reject() : finish();
      await waitForWaitersOn(pid, 1);
      const second = firstMove === 'reject' ? finish() : reject();
      await waitForWaitersOn(pid, 2);
      release();
      await holder;
      const [a, b] = await Promise.allSettled([first, second]);
      expect(a.status).toBe('fulfilled');
      expect(b.status).toBe('rejected');
      // #6577: the loser is refused for the right reason, not just refused.
      expect((b as PromiseRejectedResult).reason.extensions?.code).toBe(firstMove === 'reject' ? 'TASK_NOT_ASSIGNEE' : 'TASK_ENDED');
      expect((await row(t.id)).status).toBe(firstMove === 'reject' ? 'backlog' : 'finished');
    } finally { release(); await holder; }
  });

  it('judges an ended task after waiting for its row lock', async () => {
    const t = await anneTask();
    const { pid, release, holder } = await holdTaskRow(t.id, async tx => {
      await tx.agentTask.update({ where: { id: t.id }, data: { status: 'cancelled', cancelledAt: new Date() } });
    }, 60_000);
    try {
      const attempt = asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
      const outcome = attempt.then(() => null, (error: unknown) => error);
      await waitForWaitersOn(pid, 1);
      release();
      await holder;
      const error = await outcome;
      expect(error).toBeInstanceOf(GraphQLError);
      expect((error as GraphQLError).extensions?.code).toBe('TASK_ENDED');
      expect((await row(t.id)).status).toBe('cancelled');
      expect((await events(t.id)).filter(e => e.type === 'task.rejected')).toHaveLength(0);
    } finally { release(); await holder; }
  }, 90_000);

  it('reports the rejected task to the external-id change feed', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Linked', externalId: 'item-6054', assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const plain = await anneTask({ start: false });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: plain.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    await settleTeamEventHorizon(db);
    const page = await (resolvers.Query as any).agentTaskExternalIdChanges({}, { appRef: app.id }, ctx(mia.id));
    expect(page.changes).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'REJECTED', externalId: 'item-6054', task: expect.objectContaining({ id: t.id, status: 'backlog' }) })]));
    expect(page.changes.some((change: { task: { id: string } }) => change.task.id === plain.id)).toBe(false);
  });

  // #6577: the owner walk is bounded and cycle-aware. Parentage is permanent in the database, so these fixtures lift that
  // trigger inside one private test transaction, the way the legacy-creator fixture above lifts its fence.
  const withParentageEditable = (fn: (tx: Prisma.TransactionClient) => Promise<void>) =>
    db.$transaction(async tx => {
      await tx.$executeRawUnsafe('ALTER TABLE agent_tasks DISABLE TRIGGER trg_agent_tasks_number_immutable');
      await fn(tx);
      await tx.$executeRawUnsafe('ALTER TABLE agent_tasks ENABLE TRIGGER trg_agent_tasks_number_immutable');
    }, { timeout: 60_000 });
  const rejectedEvents = async (taskId: string) => (await events(taskId)).filter(e => e.type === 'task.rejected');

  it('refuses a task whose ancestry is a cycle with TASK_ANCESTRY_INVALID and writes nothing', async () => {
    const t = await anneTask();
    const above = await db.agentTask.create({ data: { appId: app.id, parentTaskId: t.id, title: 'Child', ownerWorkerId: liam.id } });
    await withParentageEditable(async tx => { await tx.agentTask.update({ where: { id: t.id }, data: { parentTaskId: above.id } }); });
    const before = await snapshot(t.id);
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_ANCESTRY_INVALID');
    expect(await snapshot(t.id)).toEqual(before);
    expect(await rejectedEvents(t.id)).toHaveLength(0);
    expect(await db.workerDeliveryTaskEvent.count({ where: { workerId: { in: [anne.id, liam.id, rook.id] } } })).toBe(0);
  });

  it(`refuses an ancestry deeper than ${MAX_OWNER_WALK_DEPTH} with TASK_ANCESTRY_INVALID and writes nothing`, async () => {
    const root = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Root', owner: { worker: rook.id } } }, ctx(mia.id));
    const flat = [] as { id: string }[];
    for (let i = 0; i <= MAX_OWNER_WALK_DEPTH + 2; i += 1) {
      flat.push(await db.agentTask.create({ data: { appId: app.id, parentTaskId: root.id, title: `Link ${i}`, ownerWorkerId: liam.id, ...(i === 0 ? { assigneeWorkerId: anne.id, assignedAt: new Date() } : {}) } }));
    }
    // Chain them: link 0 under link 1 under ... under the last link, which stays under the root. A chain no real handle could name.
    await withParentageEditable(async tx => {
      for (let i = 0; i < flat.length - 1; i += 1) await tx.agentTask.update({ where: { id: flat[i]!.id }, data: { parentTaskId: flat[i + 1]!.id } });
    });
    const before = await snapshot(flat[0]!.id);
    await expectCode(asWorker(anne, () => M.rejectAgentTask({}, { taskRef: flat[0]!.id, reason: { code: 'REFUSED' } }, ctx(mia.id))), 'TASK_ANCESTRY_INVALID');
    expect(await snapshot(flat[0]!.id)).toEqual(before);
    expect(await rejectedEvents(flat[0]!.id)).toHaveLength(0);
  }, 90_000);

  it('still rejects through the deepest ancestry a task handle can name, and wakes the root owner', async () => {
    const root = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Root', owner: { worker: rook.id } } }, ctx(mia.id));
    let parentId: string = root.id;
    for (let depth = 1; depth < 15; depth += 1) parentId = (await db.agentTask.create({ data: { appId: app.id, parentTaskId: parentId, title: `Level ${depth}`, ownerWorkerId: liam.id } })).id;
    const leaf = await db.agentTask.create({ data: { appId: app.id, parentTaskId: parentId, title: 'Leaf', ownerWorkerId: liam.id, assigneeWorkerId: anne.id, assignedAt: new Date() } });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: leaf.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    expect((await row(leaf.id)).status).toBe('backlog');
    const wakes = await pendingTaskWakes(db, [rook.id], new Date());
    expect((wakes.get(rook.id) ?? []).filter(e => e.taskId === leaf.id && e.event === 'REJECTED')).toHaveLength(1);
  });

  it('creates no delivery for a legacy creator stamp that names a worker of another App', async () => {
    const organizationId = (await db.app.findUniqueOrThrow({ where: { id: app.id } })).organizationId;
    const other = await db.app.create({ data: { organizationId, name: 'Other', urn: `hb-other-${Math.floor(Math.random() * 1_000_000)}.example:other` }, select: { id: true } });
    const outsider = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: other.id, agentId: teamAgent.id, name: 'Outsider', slug: 'outsider', role: 'engineer', heldByUserId: mia.id },
      select: { id: true },
    });
    const t = await anneTask({ start: false });
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('ALTER TABLE agent_tasks DISABLE TRIGGER worker_reference_fence_1162');
      await tx.agentTask.update({ where: { id: t.id }, data: { createdByWorkerId: outsider.id } });
      await tx.$executeRawUnsafe('ALTER TABLE agent_tasks ENABLE TRIGGER worker_reference_fence_1162');
    });
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    expect(await rejectedEvents(t.id)).toHaveLength(1);
    expect(await db.workerDeliveryTaskEvent.count({ where: { workerId: outsider.id } })).toBe(0);
    expect((await pendingTaskWakes(db, [outsider.id], new Date())).get(outsider.id) ?? []).toEqual([]);
  });

  it('stops waking a rejection recipient once its App is uninstalled', async () => {
    const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Review', owner: { worker: liam.id }, assignee: { worker: anne.id } } }, ctx(mia.id));
    await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    const woken = async () => ((await pendingTaskWakes(db, [liam.id], new Date())).get(liam.id) ?? []).filter(e => e.taskId === t.id && e.event === 'REJECTED');
    expect(await woken()).toHaveLength(1);
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    expect(await woken()).toHaveLength(0);
  });

  it('stamps the waiting mark end with the rejection instant, so the application ends it and not only the trigger', async () => {
    const t = await anneTask();
    await asWorker(anne, () => M.setAgentTaskWaiting({}, { taskRef: t.id, reason: 'Waiting on a gate' }, ctx(mia.id)));
    // The trigger (agent_tasks_waiting_mark_end) clears a mark too, but stamps it with the database clock. With the
    // application clock set far in the past the two stamps differ, so only the application's own write can produce this
    // exact instant: removing the `waitingEndData` call from the reject write turns this red.
    const at = new Date('2020-01-02T03:04:05.678Z');
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    try {
      await asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code: 'REFUSED' } }, ctx(mia.id)));
    } finally { vi.useRealTimers(); }
    const after = await row(t.id);
    expect(after.rejectedAt).toEqual(at);
    expect(after.waitingEndedAt).toEqual(at);
  });
});

/** Holds `FOR UPDATE` on a task row until `release()`; resolves once it holds it, with its backend pid, so a waiter can be told from any other lock wait. */
async function holdTaskRow(taskId: string, after?: (tx: Prisma.TransactionClient) => Promise<void>, timeout = 30_000) {
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  let locked!: (pid: number) => void;
  const isLocked = new Promise<number>(r => { locked = r; });
  const holder = db.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM agent_tasks WHERE id = ${taskId} FOR UPDATE`;
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    locked(pid);
    await held;
    if (after) await after(tx);
  }, { timeout });
  return { pid: await isLocked, release, holder };
}

/**
 * #6577: waits until `n` backends are blocked, directly or behind another waiter, on the lock `holderPid` holds. It counts this
 * test's own waiters, not every `Lock` wait in the database, so another connection's wait cannot satisfy it early.
 */
async function waitForWaitersOn(holderPid: number, n: number) {
  for (let i = 0; i < 200; i += 1) {
    const [{ waiting }] = await db.$queryRaw<{ waiting: bigint }[]>`
      WITH RECURSIVE blocked(pid) AS (
        SELECT a.pid FROM pg_stat_activity a
        WHERE a.datname = current_database() AND ${holderPid}::int = ANY (pg_blocking_pids(a.pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY (pg_blocking_pids(a.pid))
        WHERE a.datname = current_database()
      )
      SELECT count(*)::bigint AS waiting FROM blocked`;
    if (Number(waiting) >= n) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${n} waiters on backend ${holderPid}`);
}
