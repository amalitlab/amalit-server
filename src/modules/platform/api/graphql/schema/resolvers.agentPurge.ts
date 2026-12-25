/**
 * #5839 — `purgeDeletedAgents`, the platform-admin purge of deleted Agents
 * (hrn:node:hadronmemory.com:specs:cor:dmo:010:04, "Purging a deleted Agent"). The rules live in
 * `lib/agentPurge/purge.ts`; this door is the gate.
 */
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { isPlatformAdmin, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { purgeDeletedAgents } from '../../../lib/agentPurge/purge.js';

export const agentPurgeMutations = {
  /**
   * A platform admin only, judged before any input is read or any row is looked up, so the answer to everyone else is
   * the same whether or not a named Agent exists. An impersonated session carries no roles and is refused here; a
   * caller with no user (an App key) is refused too, since the audit row names a person.
   */
  purgeDeletedAgents: async (
    _: unknown,
    { input }: { input: { refs: string[]; apply?: boolean | null } },
    ctx: Context,
  ) => {
    if (!isPlatformAdmin(ctx) || !ctx.userId || ctx.impersonation) throw authorizationDenied();
    return purgeDeletedAgents(ctx.db, { refs: input.refs, apply: input.apply === true, actorUserId: ctx.userId });
  },
};
