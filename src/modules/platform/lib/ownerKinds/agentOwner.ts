/**
 * The Agent as an owner of a scope (#6153; `core/needs.ts`, "What can own a scope or a template"). Each member is the
 * body `core`'s scope doors held for the Agent until `core` asked a register (`core/lib/scopes.ts`,
 * `core/api/graphql/schema/resolvers.scope.ts`), moved with its reads, their order and their client. Loaded on the
 * call by `../ownerKinds.ts`. An Agent owns no template (`chk_memory_config_template_owner`).
 */
import type { OwnerKind } from '../../../core/needs.js';
import {
  isOwnerOrOrgMember,
  requireAgentAccess,
} from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveReadableAgentRef } from '../auth/readableAgentRef.js';
import { resolveAgentRef } from '../entityRef/agentRef.js';
import { allowed } from '../../../core/lib/auth/allowed.js';

export const agentOwnerKind: OwnerKind = {
  word: 'AGENT',
  column: 'agentId',
  resolve: ({ db, ref }) => resolveAgentRef(db, ref),
  async urnOf({ db, id, includeRemoved }) {
    const row = includeRemoved
      ? await db.agent.findUnique({ where: { id }, select: { urn: true } })
      : await db.agent.findFirst({ where: { id, deletedAt: null }, select: { urn: true } });
    return row?.urn ?? null;
  },
  scope: {
    async ownerForWrite({ ctx, ref }) {
      // #1944: through the read gate, so an Agent the caller can't read answers
      // as absent (as a retired one does); the write gate below decides the rest.
      const agent = await resolveReadableAgentRef(ctx, ref);
      return { id: agent.id, manages: await allowed(() => requireAgentAccess(ctx, agent, 'ADMIN')) };
    },
    async manages({ ctx, id }) {
      const agent = await ctx.db.agent.findFirst({
        where: { id, deletedAt: null },
        select: { organizationId: true, ownerUserId: true },
      });
      if (!agent) return false;
      return allowed(() => requireAgentAccess(ctx, agent, 'ADMIN'));
    },
    async reads({ ctx, id }) {
      const agent = await ctx.db.agent.findFirst({
        where: { id, deletedAt: null },
        select: { organizationId: true, ownerUserId: true, visibility: true },
      });
      if (!agent) return false;
      // Impersonation is bounded to the ONE shared org (#876 / #1094): a PUBLIC
      // Agent elsewhere is outside the support view, whatever its visibility
      // (Copilot on PR #1160).
      if (ctx.impersonation && agent.organizationId !== ctx.impersonation.orgId) return false;
      return agent.visibility === 'PUBLIC' || isOwnerOrOrgMember(ctx, agent);
    },
    async readableWhere({ ctx, memberOrgIds, platformAdmin }) {
      // Platform admin: every LIVE Agent's scope (#6373: `canReadScope` hides a soft-deleted one) but a user-owned Agent's that is not theirs (spec 047 strict ownership).
      if (platformAdmin) return { agentId: { not: null }, agent: { deletedAt: null }, NOT: { agent: { ownerUserId: { not: null, notIn: [ctx.userId!] } } } };
      const identityArms = ctx.impersonation ? [] : [{ ownerUserId: ctx.userId }];
      return {
        agent: {
          deletedAt: null,
          OR: [
            // PUBLIC admits anyone — except a support view, bounded to its org.
            ...(ctx.impersonation ? [] : [{ visibility: 'PUBLIC' as const }]),
            ...identityArms,
            { organizationId: { in: [...memberOrgIds] } },
          ],
        },
      };
    },
    inOrganizationWhere: async ({ organizationId }) => ({ agent: { organizationId } }),
  },
};
