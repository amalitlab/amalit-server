import type { AuthRequest } from '../../auth/lib/auth/authRequest.js';
import type { UserMergeCollision } from '../../auth/needs.js';
import { canReadApp, requireReadableAgent } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { readableMemoryMergeCollisions } from '../../core/lib/userMergeCollisions.js';
import { AgentNotFoundError } from '../../../shared/lib/entityRef/errors.js';

/** #838: platform-owned collisions plus core's; expose identifiers only through the usual record gates. */
export async function readableUserMergeCollisions(ctx: AuthRequest, sourceId: string, targetId: string): Promise<UserMergeCollision[]> {
  const collisions = await ctx.db.$queryRaw<UserMergeCollision[]>`
    SELECT 'app' AS kind, s.app_id AS "resourceId", 'target-wins' AS rule
      FROM app_members s JOIN app_members t ON t.app_id = s.app_id
      WHERE s.user_id = ${sourceId} AND t.user_id = ${targetId}
    UNION ALL
    SELECT 'agent-subscription', s.agent_id, 'strongest-live-subscription'
      FROM agent_subscriptions s JOIN agent_subscriptions t ON t.agent_id = s.agent_id
      WHERE s.user_id = ${sourceId} AND t.user_id = ${targetId}`;
  const [apps, agents, memories] = await Promise.all([
    ctx.db.app.findMany({ where: { id: { in: collisions.filter(c => c.kind === 'app').map(c => c.resourceId) }, deletedAt: null } }),
    ctx.db.agent.findMany({ where: { id: { in: collisions.filter(c => c.kind === 'agent-subscription').map(c => c.resourceId) }, deletedAt: null } }),
    readableMemoryMergeCollisions(ctx, sourceId, targetId),
  ]);
  const readableApps = new Set((await Promise.all(apps.map(async app => await canReadApp(ctx, app) ? app.id : null))).filter((id): id is string => id !== null));
  const readableAgents = new Set((await Promise.all(agents.map(async agent => {
    try { await requireReadableAgent(ctx, agent, agent.id); return agent.id; }
    catch (e) { if (e instanceof AgentNotFoundError) return null; throw e; }
  }))).filter((id): id is string => id !== null));
  return [...collisions.filter(c => c.kind === 'app' ? readableApps.has(c.resourceId) : readableAgents.has(c.resourceId)), ...memories];
}
