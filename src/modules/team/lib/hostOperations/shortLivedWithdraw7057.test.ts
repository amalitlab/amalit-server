/**
 * #7057 — a short-lived worker that is given a task while its session-end request is open is not ended.
 *
 * cor:agt:050:10, the short-lived paragraph (Proposed; Holger's G7 ruling): "While any task assigned to it has not
 * finished or been cancelled, [...] nothing asks it to end its session, the platform issues no end-session for it".
 * Vera's spec check (hadron-server#7057, comment 7789527476) settles the choice: the request is WITHDRAWN, the
 * assignment is not refused. When its last task later ends it is asked again, with its own full grace.
 *
 * Observed 2026-12-16 (worker Tove): the request was created at 22:49:25 (due 22:59:25), a task was assigned at
 * 22:50:51 and started at 22:53:17, and the platform still issued worker.end at 22:59:57.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { setUpResetFixture, type ResetFixture } from '../../test/contextResetFixture.js';
import { lockWorkersForAssignment } from '../../../platform/lib/agentTasks/workerLock.js';
import { resolveSessionEndRequest, sweepSessionEndRequests } from './sessionEnd.js';
import { pendingTaskWakes } from '../../../proj/lib/agentTasks/taskWakes.js';
import { loadWorkerWorkStates } from '../../../proj/lib/agentTasks/matcher.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const T = resolvers.AgentTask as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let f: ResetFixture;

const requestOf = (taskId: string) =>
  db.taskSessionEndRequest.findFirstOrThrow({ where: { taskId }, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }] });
const ends = () => db.hostOperation.findMany({ where: { type: 'worker.end' } });
const setLifecycle = (lifecycle: 'LONG_LIVED' | 'SHORT_LIVED') => db.agent.update({ where: { id: f.agentId }, data: { lifecycle } });
const unassigned = () =>
  db.agentTask.create({ data: { appId: f.app.id, title: 'Next', ownerUserId: f.manager.id, closeSessionWhenDone: false }, select: { id: true } });
/** Peter's direct assignment, as on 2026-12-16 (assignAgentTask). */
const assignKit = async () => {
  const t = await unassigned();
  await M.assignAgentTask({}, { taskRef: t.id, assignee: { worker: f.kit.id } }, ctx(f.manager.id));
  return t;
};
const startAsKit = (taskId: string) => f.asWorker(f.kit, () => M.startAgentTask({}, { taskRef: taskId }, ctx(f.holder.id)));
/** A pending task written straight to the table: an assignment that no resolver path withdrew the request for. */
const pendingTaskDirect = () =>
  db.agentTask.create({
    data: { appId: f.app.id, title: 'Direct', ownerUserId: f.manager.id, assigneeWorkerId: f.kit.id, status: 'pending', assignedAt: new Date(), closeSessionWhenDone: false },
    select: { id: true },
  });
const endWakes = async () =>
  ((await pendingTaskWakes(db, [f.kit.id], new Date())).get(f.kit.id) ?? []).filter((w) => w.event === 'END_SESSION');
/** The task text's ask, in the words the asked worker acts on (AgentTask.sessionEndRequest, read as Kit). */
const askOn = (taskId: string) =>
  f.asWorker(f.kit, async () => T.sessionEndRequest(await db.agentTask.findUniqueOrThrow({ where: { id: taskId } }), {}, ctx(f.holder.id)));

beforeEach(async () => {
  f = await setUpResetFixture();
  await setLifecycle('SHORT_LIVED');
});

describe('a task assigned during the grace withdraws the request (cor:agt:050:10, short-lived)', () => {
  it('Tove\'s timeline: finish the last task, assign and start another before dueAt: at dueAt no worker.end, the request is WITHDRAWN', async () => {
    const first = await f.startedTask();
    await f.finish(first.id);
    const asked = await requestOf(first.id);
    const next = await assignKit();
    await startAsKit(next.id);
    // Withdrawn at the assignment, not only at dueAt.
    expect(await db.taskSessionEndRequest.findUniqueOrThrow({ where: { id: asked.id } })).toMatchObject({ resolution: 'withdrawn' });
    await sweepSessionEndRequests(db, asked.dueAt);
    expect(await resolveSessionEndRequest(db, asked.id, asked.dueAt)).toBeNull();
    expect(await ends()).toEqual([]);
    expect((await db.session.findUniqueOrThrow({ where: { id: f.session.id } })).endedAt).toBeNull();
  });

  it('nothing still asks: no END_SESSION wake, and the task text reads the request as withdrawn', async () => {
    const first = await f.startedTask();
    await f.cancel(first.id); // someone else ended it, so Kit is woken for the ask
    expect((await endWakes()).map((w) => w.taskId)).toEqual([first.id]);
    await assignKit();
    expect(await endWakes()).toEqual([]);
    expect(await askOn(first.id)).toMatchObject({ resolution: 'WITHDRAWN' });
  });

  it('a task created with Kit as its assignee withdraws it too', async () => {
    const first = await f.startedTask();
    await f.finish(first.id);
    await M.createAgentTask({}, { input: { appRef: f.app.id, title: 'Created for Kit', assignee: { worker: f.kit.id } } }, ctx(f.manager.id));
    expect(await requestOf(first.id)).toMatchObject({ resolution: 'withdrawn' });
  });

  it('a task reassigned to Kit withdraws it too', async () => {
    const first = await f.startedTask();
    await f.finish(first.id);
    const t = await unassigned();
    await M.assignAgentTask({}, { taskRef: t.id, assignee: { worker: f.ada.id } }, ctx(f.manager.id));
    await M.reassignAgentTask({}, { taskRef: t.id, assignee: { worker: f.kit.id } }, ctx(f.manager.id));
    expect(await requestOf(first.id)).toMatchObject({ resolution: 'withdrawn' });
  });

  it('a later ask gets its full grace: asked, assigned, finished and asked again; at the first dueAt nothing is ended', async () => {
    const first = await f.startedTask();
    await f.finish(first.id);
    const a = await requestOf(first.id);
    const next = await assignKit();
    await startAsKit(next.id);
    await f.finish(next.id);
    const b = await requestOf(next.id);
    expect(b.resolution).toBeNull();
    expect(b.dueAt.getTime()).toBeGreaterThan(a.dueAt.getTime());
    // At the first request's dueAt, no task is open, yet the second ask's grace still runs.
    await sweepSessionEndRequests(db, a.dueAt);
    expect(await ends()).toEqual([]);
    // At the second one's dueAt the ordinary rule ends it.
    await sweepSessionEndRequests(db, b.dueAt);
    expect((await ends()).map((o) => o.args)).toEqual([{ workerId: f.kit.id, sessionId: f.session.id }]);
  });
});

describe('the decision at dueAt re-reads the worker\'s tasks (the fence)', () => {
  it('an open task the assignment did not withdraw for is seen at dueAt: WITHDRAWN, no worker.end', async () => {
    const first = await f.startedTask();
    await f.finish(first.id);
    const r = await requestOf(first.id);
    await pendingTaskDirect();
    expect(await resolveSessionEndRequest(db, r.id, r.dueAt)).toBe('withdrawn');
    expect(await ends()).toEqual([]);
  });

  it('a later request for the same worker is seen at dueAt: the earlier one is WITHDRAWN, so it cannot end the session before the later grace', async () => {
    const first = await f.startedTask();
    await f.finish(first.id);
    const a = await requestOf(first.id);
    // The next task is written straight to the table, so no assignment withdrew A; finishing it asks again (B).
    const next = await f.startedTask();
    await f.finish(next.id);
    expect(await db.taskSessionEndRequest.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ resolution: null });
    expect(await resolveSessionEndRequest(db, a.id, a.dueAt)).toBe('withdrawn');
    expect(await ends()).toEqual([]);
  });

  it('an assignment holding the per-worker lock is waited for: the decision sees its task and withdraws', async () => {
    const first = await f.startedTask();
    await f.finish(first.id);
    const r = await requestOf(first.id);
    let release!: () => void;
    const held = new Promise<void>((res) => { release = res; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((res) => { locked = res; });
    const assignment = db.$transaction(async (tx) => {
      await lockWorkersForAssignment(tx, [f.kit.id]);
      locked();
      await held;
      await tx.agentTask.create({
        data: { appId: f.app.id, title: 'Racing', ownerUserId: f.manager.id, assigneeWorkerId: f.kit.id, status: 'pending', assignedAt: new Date(), closeSessionWhenDone: false },
      });
    }, { timeout: 20_000 });
    await lockTaken;
    let decided = false;
    const decision = resolveSessionEndRequest(db, r.id, r.dueAt).then((v) => { decided = true; return v; });
    await new Promise((res) => setTimeout(res, 300));
    expect(decided).toBe(false);
    release();
    await assignment;
    expect(await decision).toBe('withdrawn');
    expect(await ends()).toEqual([]);
  });
});

describe('unchanged (controls)', () => {
  it('a LONG_LIVED worker with a closeSessionWhenDone task is ended after the grace, even beside another open task assigned during it', async () => {
    await setLifecycle('LONG_LIVED');
    const t = await f.startedTask({ close: true });
    await f.finish(t.id);
    const r = await requestOf(t.id);
    await assignKit();
    expect(await requestOf(t.id)).toMatchObject({ resolution: null });
    expect(await resolveSessionEndRequest(db, r.id, r.dueAt)).toBe('end-issued');
  });

  it('a leave-alone short-lived worker with a closeSessionWhenDone task is ended after the grace, even beside another open task assigned during it', async () => {
    await db.worker.update({ where: { id: f.kit.id }, data: { leaveAlone: true, leaveAloneReason: 'migration', leaveAloneAt: new Date() } });
    const t = await f.startedTask({ close: true });
    await f.finish(t.id);
    const r = await requestOf(t.id);
    await assignKit();
    expect(await requestOf(t.id)).toMatchObject({ resolution: null });
    expect(await resolveSessionEndRequest(db, r.id, r.dueAt)).toBe('end-issued');
  });

  it('the matcher still holds new work back while a request is open', async () => {
    const t = await f.startedTask();
    await f.finish(t.id);
    const state = (await loadWorkerWorkStates(db, f.app.id, new Date())).find((w) => w.id === f.kit.id)!;
    expect(state.endingSession).toBe(true);
  });
});
