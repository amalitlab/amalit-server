/**
 * #8882 (#6382 W8): a main-Agent Worker with no memory of its own sheds into the App's shared memory, under its own
 * `workers:<worker-id>:` prefix. The host's checkpoint is written there, and a named checkpoint node outside that prefix
 * (another Worker's, or the shared memory's root) is refused.
 */
import { beforeEach, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { code, PROC, setUpResetFixture, type ResetFixture } from '../../test/contextResetFixture.js';
vi.mock('../../../core/services/embedding/enqueue.js', async (original) => ({
  ...await original<typeof import('../../../core/services/embedding/enqueue.js')>(), enqueueNodeEmbedding: vi.fn(async () => {}),
}));
vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let f: ResetFixture;
let sharedId: string;
beforeEach(async () => {
  f = await setUpResetFixture();
  // W2's trigger makes the installed Agent the App's main Agent; Kit then has no memory of its own.
  await db.appAgent.create({ data: { appId: f.app.id, agentId: f.agentId } });
  const org = await db.organization.findUniqueOrThrow({ where: { id: f.orgId } });
  sharedId = (await db.memory.create({
    data: { id: generateId(), organizationId: f.orgId, appId: f.app.id, urn: `${org.urn}:team-shared-8882`, name: 'shared', class: 'app', sharedMemoryOfAgentId: f.agentId },
  })).id;
  await db.worker.update({ where: { id: f.kit.id }, data: { memoryId: null } });
});

async function claimed() {
  const s = await f.collectedReset();
  await f.step('claimContextReset', { resetId: s.resetId, epoch: 0, process: PROC });
  return s;
}
const register = (s: { resetId: string; taskId: string }, extra: Record<string, unknown>) =>
  f.step('registerContextResetRecovery', { resetId: s.resetId, epoch: 1, sessionId: f.session.id, taskId: s.taskId, ...extra });
const node = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: sharedId, loc, name: loc, content: 'cp' }, select: { id: true } });

it('writes the host checkpoint under workers:<id>:sheds in the App\'s shared memory', async () => {
  const s = await claimed();
  const out = await register(s, { checkpoint: { title: 'Recovery', content: 'kit checkpoint' } });
  expect(out).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
  const written = await db.node.findUniqueOrThrow({ where: { id: out.reset.recoveryRef.checkpointNodeId } });
  expect(written.memoryId).toBe(sharedId);
  expect(written.loc).toMatch(new RegExp(`^workers:${f.kit.id}:sheds:auto-\\d{4}-\\d{2}-\\d{2}T\\d{6}Z$`));
});

it.each(['another Worker\'s prefix', 'the shared memory\'s root'])('refuses a named checkpoint under %s', async (where) => {
  const s = await claimed();
  const n = await node(where.startsWith('another') ? `workers:${f.ada.id}:sheds:x` : 'sheds:x');
  expect(await code(register(s, { checkpointNode: n.id }))).toBe('RECOVERY_REF_INVALID');
});

it('admits a named checkpoint under the Worker\'s own prefix', async () => {
  const s = await claimed();
  const n = await node(`workers:${f.kit.id}:sheds:mine`);
  const out = await register(s, { checkpointNode: n.id });
  expect(out).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
  expect(out.reset.recoveryRef.checkpointNodeId).toBe(n.id);
});
