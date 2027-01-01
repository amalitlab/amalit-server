import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { testContext } from '../../modules/core/test/testContext.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { idleWindowMsFor } from '../../shared/lib/sessionIdleWindow.js';

/**
 * A session of the user that a newer one has superseded (#3818): its id, for a test that presents it and expects the
 * refusal. Binds twice to one worker, the first after it has idled past the supersede window.
 */
export async function supersededSession(userId: string): Promise<string> {
  const M = resolvers.Mutation as Record<string, (...args: unknown[]) => Promise<{ id: string }>>;
  const ctx = testContext(db, { userId, roles: ['READER'] });
  // Names are unique per call, so a second call for one user builds its own App, Agent and Worker.
  const unique = generateId();
  const app = await db.app.create({ data: { ownerUserId: userId, name: `rl-sup-${unique}`, urn: `hrn:app:test:rl-sup-${unique}` } });
  const agent = await db.agent.create({ data: { ownerUserId: userId, name: `rl-role-${unique}`, urn: `hrn:agent:test:rl-role-${unique}` } });
  await serveAgentBootPrompt(db, agent.id, 'Synthetic boot prompt.');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: `rl-${unique}`, slug: `rl-${unique}`, heldByUserId: userId } });
  const bind = () => M.startSession({}, { input: { id: generateId(), workerRef: worker.id, tool: 'codex', force: false } }, ctx);
  const a = await bind();
  // Older than the window after which a session counts as idle, whatever this process is configured with.
  const old = new Date(Date.now() - 3 * idleWindowMsFor('DEVELOPER'));
  await db.session.update({ where: { id: a.id }, data: { startedAt: old, updatedAt: old } });
  await bind();
  return a.id;
}
