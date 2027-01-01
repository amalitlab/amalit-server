/**
 * #6211 (hrn:node:hadronmemory.com:specs:cor:agt:050:10, "A worker's own lifecycle") — the session end and the
 * host's agentless end take the worker's EFFECTIVE lifecycle: its own (`Worker.lifecycleOverride`) when set, else its
 * Agent's. Leave-alone still wins over either.
 *
 * Fixture: Kit is cast from the reset fixture's Agent, with an open session; `resetContextAfterTask` is off so a finish
 * asks only for the session end. Each test sets the Agent's lifecycle and Kit's own one explicitly.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import { setUpResetFixture, code, type ResetFixture } from '../../test/contextResetFixture.js';
import { workerLifecycle } from './sessionEnd.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

type Lifecycle = 'LONG_LIVED' | 'SHORT_LIVED';
let f: ResetFixture;

const setAgent = (lifecycle: Lifecycle) => db.agent.update({ where: { id: f.agentId }, data: { lifecycle } });
const setOwn = (lifecycleOverride: Lifecycle | null) => db.worker.update({ where: { id: f.kit.id }, data: { lifecycleOverride } });
const requestOf = (taskId: string) => db.taskSessionEndRequest.findFirst({ where: { taskId }, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }] });
const pendingTask = () =>
  db.agentTask.create({
    data: { appId: f.app.id, title: 'Next', ownerUserId: f.manager.id, assigneeWorkerId: f.kit.id, status: 'pending', assignedAt: new Date(), closeSessionWhenDone: false },
    select: { id: true },
  });
const endAgentless = () =>
  M.endAgentlessSession({}, { input: { appRef: f.app.id, workerRef: f.kit.id, sessionId: f.session.id, reason: 'AGENT_ABSENT' } }, f.keyCtx(f.orca1));
const sessionEnded = async () => (await db.session.findUniqueOrThrow({ where: { id: f.session.id }, select: { endedAt: true } })).endedAt !== null;

beforeEach(async () => {
  f = await setUpResetFixture();
  await db.agent.update({ where: { id: f.agentId }, data: { resetContextAfterTask: false } });
});

describe('workerLifecycle (the one read behind the session end and the agentless end)', () => {
  it('reads the worker\'s own lifecycle when set, else its Agent\'s', async () => {
    const shortLived = async () => (await db.$transaction((tx) => workerLifecycle(tx, f.kit.id))).shortLived;
    await setAgent('LONG_LIVED');
    expect(await shortLived()).toBe(false);
    await setOwn('SHORT_LIVED');
    expect(await shortLived(), 'own SHORT_LIVED on a LONG_LIVED Agent').toBe(true);
    await setAgent('SHORT_LIVED');
    await setOwn('LONG_LIVED');
    expect(await shortLived(), 'own LONG_LIVED on a SHORT_LIVED Agent').toBe(false);
    await setOwn(null);
    expect(await shortLived(), 'cleared: the Agent\'s again').toBe(true);
  });
});

describe('the session end (cor:agt:050:10, the short-lived paragraph)', () => {
  it('a worker short-lived by its own lifecycle under a LONG_LIVED Agent is asked to end when its last task ends, with closeSessionWhenDone no', async () => {
    await setAgent('LONG_LIVED');
    await setOwn('SHORT_LIVED');
    const t = await f.startedTask({ close: false });
    await f.finish(t.id);
    expect(await requestOf(t.id), 'the override was not read: no session end was asked').toMatchObject({ workerId: f.kit.id, sessionId: f.session.id });
    const [e] = await db.agentTeamEvent.findMany({ where: { type: 'task.session-end-requested', taskId: t.id } });
    expect(e!.payload).toMatchObject({ lifecycle: 'SHORT_LIVED' });
  });

  it('short-lived by its own lifecycle: another open task keeps it up even with closeSessionWhenDone yes', async () => {
    await setAgent('LONG_LIVED');
    await setOwn('SHORT_LIVED');
    const t = await f.startedTask({ close: true });
    await pendingTask();
    await f.finish(t.id);
    expect(await requestOf(t.id)).toBeNull();
  });

  it('a worker long-lived by its own lifecycle under a SHORT_LIVED Agent is not asked by the lifecycle; closeSessionWhenDone decides', async () => {
    await setAgent('SHORT_LIVED');
    await setOwn('LONG_LIVED');
    const quiet = await f.startedTask({ close: false });
    await f.finish(quiet.id);
    expect(await requestOf(quiet.id), 'the Agent\'s SHORT_LIVED asked although the worker is long-lived by its own lifecycle').toBeNull();
    const asked = await f.startedTask({ close: true });
    await pendingTask();
    await f.finish(asked.id);
    const r = await requestOf(asked.id);
    expect(r).toMatchObject({ sessionId: f.session.id });
    const [e] = await db.agentTeamEvent.findMany({ where: { type: 'task.session-end-requested', taskId: asked.id } });
    expect(e!.payload, 'asked by the flag, not by the lifecycle').not.toHaveProperty('lifecycle');
  });

  it('leave-alone still wins over a short-lived own lifecycle: the last task ending with closeSessionWhenDone no asks nothing', async () => {
    await setAgent('LONG_LIVED');
    await setOwn('SHORT_LIVED');
    await db.worker.update({ where: { id: f.kit.id }, data: { leaveAlone: true, leaveAloneReason: 'migration', leaveAloneAt: new Date() } });
    const t = await f.startedTask({ close: false });
    await f.finish(t.id);
    expect(await requestOf(t.id)).toBeNull();
  });

  it('control: no own lifecycle keeps the Agent\'s rule both ways', async () => {
    await setAgent('LONG_LIVED');
    const quiet = await f.startedTask({ close: false });
    await f.finish(quiet.id);
    expect(await requestOf(quiet.id)).toBeNull();
    await setAgent('SHORT_LIVED');
    const last = await f.startedTask({ close: false });
    await f.finish(last.id);
    expect(await requestOf(last.id)).toMatchObject({ sessionId: f.session.id });
  });
});

describe('the host\'s agentless end (cor:agt:050:10, the no-agent proof)', () => {
  it('an own SHORT_LIVED on a LONG_LIVED Agent: the agentless end proceeds and ends the session', async () => {
    await setAgent('LONG_LIVED');
    await setOwn('SHORT_LIVED');
    expect(await endAgentless()).toMatchObject({ sessionId: f.session.id, ended: true });
    expect(await sessionEnded()).toBe(true);
  });

  it('an own LONG_LIVED on a SHORT_LIVED Agent: WORKER_NOT_SHORT_LIVED, and the session stays open', async () => {
    await setAgent('SHORT_LIVED');
    await setOwn('LONG_LIVED');
    expect(await code(endAgentless())).toBe('WORKER_NOT_SHORT_LIVED');
    expect(await sessionEnded()).toBe(false);
  });
});
