/**
 * #9333 (server half of amalit-cli#4630; cor:agt:050:27 part 3): a host reports "cleared": the conversation was cleared in
 * the same process, nothing stopped and nothing relaunched. SUCCEEDED needs only "cleared"; no checkpoint is required; a
 * per-host opt-in (off by default) is checked when a reset is issued; a failure never ends the session.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { code, M, NEW_PROC, PROC, setUpResetFixture, type ResetFixture } from '../../test/contextResetFixture.js';
import { CONTEXT_RESET_DONE_EVENT, isWorkerResetting } from './contextReset.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let f: ResetFixture;
beforeEach(async () => {
  f = await setUpResetFixture();
});

const reset = (id: string) => db.contextReset.findUniqueOrThrow({ where: { id } });
type Stage = { taskId: string; resetId: string; operationId: string };
const claim = (s: Stage) => f.step('claimContextReset', { resetId: s.resetId, epoch: 0, process: PROC });
const cleared = (s: Stage, process: unknown = PROC, epoch = 1) => f.step('reportContextResetCleared', { resetId: s.resetId, epoch, process });
const report = (s: Stage, input: Record<string, unknown>) =>
  M.reportHostOperation({}, { input: { appRef: f.app.id, id: s.operationId, ...input } }, f.keyCtx());

async function claimed(): Promise<Stage> {
  const s = await f.collectedReset();
  expect((await claim(s)).refused).toBeNull();
  return s;
}

describe('a host reports cleared', () => {
  it('claim → cleared → SUCCEEDED, with no checkpoint, no stop and no relaunch in the record', async () => {
    const s = await claimed();
    expect(await cleared(s)).toMatchObject({ refused: null, replayed: false, reset: { phase: 'cleared' } });
    expect(await isWorkerResetting(db, f.kit.id, f.app.id, new Date())).toBe(true);
    expect(await report(s, { outcome: 'SUCCEEDED' })).toMatchObject({ status: 'succeeded' });
    expect(await reset(s.resetId)).toMatchObject({
      phase: 'done', reason: null, recoveryRef: null, stopGrantedAt: null, agentStoppedAt: null, relaunchedAt: null, relaunchProcess: null,
    });
    expect((await reset(s.resetId)).clearedAt).not.toBeNull();
    expect(await db.agentTeamEvent.count({ where: { type: CONTEXT_RESET_DONE_EVENT } })).toBe(1);
  });

  it('SUCCEEDED before "cleared" is refused and changes nothing', async () => {
    const s = await claimed();
    await expect(report(s, { outcome: 'SUCCEEDED' })).rejects.toBeDefined();
    expect(await reset(s.resetId)).toMatchObject({ phase: 'claimed', endedAt: null });
  });

  it('a reset with a registered checkpoint clears too, and keeps its recovery', async () => {
    const s = await claimed();
    const node = await f.checkpoint();
    expect((await f.step('registerContextResetRecovery', { resetId: s.resetId, epoch: 1, checkpointNode: node.id, sessionId: f.session.id, taskId: s.taskId })).refused).toBeNull();
    expect(await cleared(s)).toMatchObject({ refused: null, reset: { phase: 'cleared' } });
    expect((await reset(s.resetId)).recoveryRef).not.toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: f.session.id } })).pendingCheckpointNodeId).toBe(node.id);
  });

  it('no checkpoint: an older checkpoint still waiting on the session is dropped, never handed over', async () => {
    const old = await f.checkpoint();
    await db.$executeRaw`UPDATE sessions SET pending_checkpoint_node_id = ${old.id} WHERE id = ${f.session.id}`;
    const s = await claimed();
    expect((await cleared(s)).refused).toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: f.session.id } })).pendingCheckpointNodeId).toBeNull();
  });

  it('a replay answers replayed; a clear for another process is refused; a second reset hands over none', async () => {
    const s = await claimed();
    await cleared(s);
    expect(await cleared(s)).toMatchObject({ refused: null, replayed: true, reset: { phase: 'cleared' } });
    expect(await code(cleared(s, NEW_PROC))).toBe('CONTEXT_RESET_WRONG_PHASE');
    expect(await reset(s.resetId)).toMatchObject({ phase: 'cleared' });
  });

  it('a clear for another process than the claim\'s is refused PROCESS_CHANGED', async () => {
    const other = await claimed();
    expect(await cleared(other, NEW_PROC)).toMatchObject({ refused: 'PROCESS_CHANGED' });
    expect(await reset(other.resetId)).toMatchObject({ phase: 'refused', reason: 'PROCESS_CHANGED' });
  });

  it('activity since the claim refuses NOT_IDLE', async () => {
    const s = await claimed();
    await db.session.update({ where: { id: f.session.id }, data: { updatedAt: new Date(Date.now() + 5_000) } });
    expect(await cleared(s)).toMatchObject({ refused: 'NOT_IDLE' });
    expect(await reset(s.resetId)).toMatchObject({ phase: 'refused', reason: 'NOT_IDLE' });
  });

  it('a stale epoch and a host of another key are refused with nothing changed', async () => {
    const s = await claimed();
    expect(await code(cleared(s, PROC, 0))).toBe('STALE_EPOCH');
    const orca2 = await f.hostKey('orca2');
    expect(await code(f.step('reportContextResetCleared', { resetId: s.resetId, epoch: 1, process: PROC }, orca2))).toBeDefined();
    expect(await reset(s.resetId)).toMatchObject({ phase: 'claimed', epoch: 1, endedAt: null });
  });

  it('a clear before the claim is refused: it is reported after the claim', async () => {
    const s = await f.collectedReset();
    expect(await code(cleared(s, PROC, 0))).toBe('CONTEXT_RESET_WRONG_PHASE');
  });
});

describe('a failure never ends the agent or the session or changes the task result', () => {
  it.each(['CLEAR_NOT_STARTED', 'CLEAR_UNVERIFIED', 'RECOVERY_NOT_STARTED', 'DIRTY_TREE', 'UNPUSHED_HEAD'])('%s ends the reset only', async (reason) => {
    const s = await claimed();
    if (reason === 'RECOVERY_NOT_STARTED') await cleared(s);
    const task = await db.agentTask.findUniqueOrThrow({ where: { id: s.taskId } });
    expect(await report(s, { outcome: 'FAILED', failureReason: `${reason}: host said so` })).toMatchObject({ status: 'failed' });
    expect(await reset(s.resetId)).toMatchObject({ phase: ['DIRTY_TREE', 'UNPUSHED_HEAD'].includes(reason) ? 'refused' : 'failed', reason });
    expect((await db.session.findUniqueOrThrow({ where: { id: f.session.id } })).endedAt).toBeNull();
    expect(await db.agentTask.findUniqueOrThrow({ where: { id: s.taskId } })).toEqual(task);
  });
});

describe('a reset in flight survives the host restarting or its opt-in being turned off', () => {
  it('the opt-in turned off between issue and report: the claim, the clear and SUCCEEDED still settle', async () => {
    const s = await f.collectedReset();
    await db.hostRegistration.updateMany({ data: { resetContextEnabled: false } });
    expect((await claim(s)).refused).toBeNull();
    expect(await cleared(s)).toMatchObject({ refused: null, reset: { phase: 'cleared' } });
    expect(await report(s, { outcome: 'SUCCEEDED' })).toMatchObject({ status: 'succeeded' });
    expect(await reset(s.resetId)).toMatchObject({ phase: 'done' });
  });

  it('a host that restarts mid-reset re-collects, reads the phase from the server, and its replayed clear changes nothing', async () => {
    const s = await claimed();
    await cleared(s);
    const before = await reset(s.resetId);
    await M.collectHostOperations({}, { appRef: f.app.id }, f.keyCtx());
    expect(await cleared(s)).toMatchObject({ refused: null, replayed: true });
    expect(await claim(s)).toMatchObject({ refused: null, replayed: true });
    expect(await reset(s.resetId)).toEqual(before);
  });
});

describe('the per-host opt-in (cor:agt:070:01)', () => {
  it('a host that never opted in registers fine without the capability, and is issued no reset', async () => {
    await db.hostRegistration.deleteMany({});
    const answer = (await f.register(f.orca1, { optedIn: false })) as { capabilities: string[]; capabilitiesNotAccepted: string[] };
    expect(answer.capabilities).toEqual([]);
    expect(answer.capabilitiesNotAccepted).toEqual(['worker.reset-context']);
    const t = await f.startedTask();
    await f.finish(t.id);
    expect(await db.contextReset.findFirstOrThrow({ where: { taskId: t.id } })).toMatchObject({ phase: 'failed', reason: 'HOST_UNSUPPORTED' });
    expect(await db.hostOperation.count()).toBe(0);
  });

  it('turned off after it registered with the capability: no reset is issued at once', async () => {
    await db.hostRegistration.updateMany({ data: { resetContextEnabled: false } });
    const t = await f.startedTask();
    await f.finish(t.id);
    expect(await db.contextReset.findFirstOrThrow({ where: { taskId: t.id } })).toMatchObject({ phase: 'failed', reason: 'HOST_UNSUPPORTED' });
  });

  it('on: the host is issued the reset and the answer names nothing left out', async () => {
    const answer = (await f.register(f.orca1)) as { capabilities: string[]; capabilitiesNotAccepted: string[] };
    expect(answer.capabilities).toEqual(['worker.reset-context']);
    expect(answer.capabilitiesNotAccepted).toEqual([]);
  });
});
