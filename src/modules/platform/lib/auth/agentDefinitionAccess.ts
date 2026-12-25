/**
 * #6715 (QMT A, QMX A; cor:dmo:050:13): the gate of an Agent's revision surface (`agentRevisions`, `createRevision`,
 * `deleteAgentRevision`, `publishRevision`, `restoreRevision`). A revision is a snapshot of the Agent's instructions kept
 * as a node of its system memory, and a restore or a publish changes the instructions served, so these doors read and
 * write the instructions.
 *
 * It is the Agent-management gate (`requireAgentAccess`, ADMIN) with its platform arm taken away: a platform ADMIN/OWNER,
 * by that role, neither reads nor writes an Agent's instructions, whoever owns the Agent. A platform admin passes only as
 * one of the Agent's definition managers ({@link managesAgentDefinition}: the owner of a person-owned Agent, a live
 * ADMIN/OWNER of an org-owned Agent's organization). Every other caller is judged exactly as before.
 */
import { authorizationDenied } from '../../../auth/lib/auth/authorizationDenied.js';
import { isPlatformAdmin, requireAgentAccess, type Context, type ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { managesAgentDefinition } from './appManagement.js';

export async function requireAgentDefinitionAccess(
  ctx: ContextBase,
  agent: { organizationId: string | null; ownerUserId: string | null },
): Promise<void> {
  await requireAgentAccess(ctx, agent, 'ADMIN');
  // An impersonated session carrying the platform role is refused too: managesAgentDefinition never admits one.
  if (isPlatformAdmin(ctx) && !(await managesAgentDefinition(ctx, agent))) throw authorizationDenied();
}
