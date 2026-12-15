import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers } from './resolvers.js';
import type { Context } from '../../../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { setUpResetFixture, type ResetFixture } from '../../../../modules/team/test/contextResetFixture.js';
import { pendingTaskWakes } from '../../../../modules/proj/lib/agentTasks/taskWakes.js';
import { lockWorkersForAssignment } from '../../../../modules/platform/lib/agentTasks/workerLock.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
let f: ResetFixture;
const reject = (id: string) => f.asWorker(f.kit, () => M.rejectAgentTask({}, { taskRef: id, reason: { code: 'REFUSED' } }, ctx(f.holder.id)));
beforeEach(async () => { f = await setUpResetFixture(); });

describe('#6054 short-lived rejection', () => {
  it('asks the short-lived worker to end after its last task and wakes it for the ask', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    const t = await f.startedTask();
    await reject(t.id);
    const req = await db.taskSessionEndRequest.findFirstOrThrow({ where: { taskId: t.id, sessionId: f.session.id } });
    const e = await db.agentTeamEvent.findUniqueOrThrow({ where: { id: req.eventId } });
    expect(e.payload).toMatchObject({ lifecycle: 'SHORT_LIVED', cause: 'rejected' });
    expect(((await pendingTaskWakes(db, [f.kit.id], new Date())).get(f.kit.id) ?? [])).toEqual(expect.arrayContaining([expect.objectContaining({ event: 'END_SESSION', taskId: t.id })]));
  });
  it('does not ask a long-lived worker even when closeSessionWhenDone is true', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'LONG_LIVED' } });
    const t = await f.startedTask({ close: true });
    await reject(t.id);
    expect(await db.taskSessionEndRequest.count({ where: { taskId: t.id } })).toBe(0);
  });
  it('does not ask while another task remains assigned', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    const t = await f.startedTask();
    await db.agentTask.create({ data: { appId: f.app.id, title: 'Other', ownerUserId: f.manager.id, assigneeWorkerId: f.kit.id, status: 'pending', assignedAt: new Date() } });
    await reject(t.id);
    expect(await db.taskSessionEndRequest.count({ where: { taskId: t.id } })).toBe(0);
  });
  it('waits for the worker assignment lock before deciding this was its last task', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    const t = await f.startedTask();
    const other = await db.agentTask.create({ data: { appId: f.app.id, title: 'Other', ownerUserId: f.manager.id, assigneeWorkerId: f.kit.id, status: 'pending', assignedAt: new Date() } });
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>(r => { locked = r; });
    const holder = db.$transaction(async tx => {
      await lockWorkersForAssignment(tx, [f.kit.id]);
      await tx.agentTask.update({ where: { id: other.id }, data: { status: 'backlog', assigneeWorkerId: null, assignedAt: null } });
      locked();
      await held;
    }, { timeout: 60_000 });
    await isLocked;
    let settled = false;
    const attempt = reject(t.id).finally(() => { settled = true; });
    try {
      await vi.waitFor(async () => {
        const [{ waiting }] = await db.$queryRaw<{ waiting: bigint }[]>`SELECT count(*)::bigint AS waiting FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`;
        expect(Number(waiting) > 0 || settled).toBe(true);
      }, { timeout: 20_000, interval: 25 });
      release();
      await holder;
      await attempt;
      expect(await db.taskSessionEndRequest.count({ where: { taskId: t.id, sessionId: f.session.id } })).toBe(1);
    } finally { release(); await holder; await attempt.catch(() => {}); }
  }, 90_000);

  it('does not ask a short-lived worker marked leave-alone', async () => {
    await db.agent.update({ where: { id: f.agentId }, data: { lifecycle: 'SHORT_LIVED' } });
    await db.worker.update({ where: { id: f.kit.id }, data: { leaveAlone: true, leaveAloneReason: 'maintenance', leaveAloneAt: new Date() } });
    const t = await f.startedTask();
    await reject(t.id);
    expect(await db.taskSessionEndRequest.count({ where: { taskId: t.id } })).toBe(0);
  });

});
