/**
 * #8881 (#6382 W7): set an (App, Agent) pair's App-level boot-prompt pointer in a fixture, where it lives since W7: on the pair's
 * Workers (every non-retired one whose source is not OWN takes it, source APP), and in its old home (the `AppAgent` row, or the
 * derived install's customisation), which `setBootPromptPointer` still writes until the contract slice. A pair with no Worker gets
 * the nameless PLATFORM Worker an install makes (`addInstallWorker`), as a fixture that writes the `app_agents` row directly has
 * none. `nodeId: null` clears it. Returns the Workers that hold it.
 *
 * It writes the columns directly, as the fixtures it replaces did: no gate and no target check (the pointer tests own those).
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { addInstallWorker } from './installWorker.js';

export async function setAppBootPromptPointer(
  db: PrismaClient,
  appId: string,
  agentId: string,
  nodeId: string | null,
  urn: string | null = nodeId ? `test:${nodeId}` : null,
): Promise<string[]> {
  const pair = { bootPromptNodeId: nodeId, bootPromptUrn: nodeId ? urn : null };
  const row = await db.appAgent.updateMany({ where: { appId, agentId }, data: pair });
  if (row.count === 0) {
    await db.appAgentCustomization.upsert({ where: { appId_agentId: { appId, agentId } }, create: { appId, agentId, ...pair }, update: pair });
  } else {
    await db.appAgentCustomization.updateMany({ where: { appId, agentId }, data: pair });
  }
  const live = { appId, agentId, retiredAt: null };
  if (nodeId && (await db.worker.count({ where: live })) === 0) await addInstallWorker(db, appId, agentId);
  await db.worker.updateMany({
    where: { ...live, OR: [{ bootPromptSource: null }, { bootPromptSource: 'APP' }] },
    data: { ...pair, bootPromptSource: nodeId ? 'APP' : null },
  });
  return (await db.worker.findMany({ where: { ...live, bootPromptSource: 'APP' }, select: { id: true }, orderBy: { id: 'asc' } })).map((w) => w.id);
}
