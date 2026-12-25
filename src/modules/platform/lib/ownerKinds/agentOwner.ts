/**
 * The Agent as an owner of a scope (#6153; `core/needs.ts`, "What can own a scope or a template"). Each member is the
 * body `core`'s scope doors held for the Agent until `core` asked a register (`core/lib/scopes.ts`,
 * `core/api/graphql/schema/resolvers.scope.ts`), moved with its reads, their order and their client. Loaded on the
 * call by `../ownerKinds.ts`. An Agent owns no template (`chk_memory_config_template_owner`).
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { OwnerKind } from '../../../core/needs.js';
import {
  isOwnerOrOrgMember,
  requireAgentAccess,
} from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveReadableAgentRef } from '../auth/readableAgentRef.js';
import { resolveAgentRef } from '../entityRef/agentRef.js';
import { allowed } from '../../../core/lib/auth/allowed.js';
import { credentialIsNarrowed, credentialReachesAgent } from '../../../core/lib/auth/credentialReach.js';
import { sessionCredentialAgentWhere } from '../auth/sessionCredentialReach.js';

type ReadableAsk = Parameters<NonNullable<OwnerKind['scope']>['readableWhere']>[0];

/** The holder's own answer: what the Agent kind lists for a caller before a worker session's credential narrows it. */
async function holderReadableWhere({ ctx, memberOrgIds, platformAdmin }: ReadableAsk): Promise<Prisma.ScopeWhereInput | null> {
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
}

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
        select: { id: true, organizationId: true, ownerUserId: true, visibility: true },
      });
      if (!agent) return false;
      // Impersonation is bounded to the ONE shared org (#876 / #1094): a PUBLIC
      // Agent elsewhere is outside the support view, whatever its visibility
      // (Copilot on PR #1160).
      if (ctx.impersonation && agent.organizationId !== ctx.impersonation.orgId) return false;
      if (agent.visibility === 'PUBLIC') return true;
      // hadron-internal#210 (cor:dmo:050:12): as `agentRowReadable`, a worker session's credential keeps, of the rest, only the Agents
      // of its own App's owner or installed in a live App of that owner; every other caller keeps the holder's answer.
      return (await isOwnerOrOrgMember(ctx, agent)) && (await credentialReachesAgent(ctx.db, ctx, agent));
    },
    async readableWhere(ask) {
      const where = await holderReadableWhere(ask);
      // The same narrowing as a filter, on every arm (the platform administrator's too): PUBLIC, or the credential's reach.
      if (!where || !credentialIsNarrowed(ask.ctx)) return where;
      const reach = ask.ctx.workerCredential?.id ? await sessionCredentialAgentWhere(ask.ctx.db, ask.ctx.workerCredential.id) : null;
      return { ...where, AND: [...[where.AND ?? []].flat(), { agent: { OR: [{ visibility: 'PUBLIC' }, ...(reach ? [reach] : [])] } }] };
    },
    inOrganizationWhere: async ({ organizationId }) => ({ agent: { organizationId } }),
  },
};
