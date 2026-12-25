import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import type { MembershipReads } from '../../auth/lib/auth/liveMemberships.js';
import { participantAppWhere } from './auth/appParticipation.js';
import { activeAppInstallLicenseIdsForAgent } from './appAgent.js';

/** Resolve only caller-eligible installing Apps; a missing selection never guesses (internal#5 ruling). */
export interface MemberAppCaller {
  db: PrismaClient | Prisma.TransactionClient;
  userId?: string | null;
  appId?: string | null;
  impersonation?: { orgId: string } | null;
  membershipReadsCache?: MembershipReads;
}

export async function selectMemberApp(ctx: MemberAppCaller, agentId: string, opts: { refuseUnavailable?: boolean } = {}) {
  if (!ctx.userId) return null;
  const participation = await participantAppWhere(ctx.db, ctx, { includeMemberships: true });
  const apps = participation ? await ctx.db.app.findMany({
    where: { AND: [participation], deletedAt: null, uninstalledAt: null,
      appAgents: { some: { agentId } }, ...(ctx.appId ? { id: ctx.appId } : {}) },
    select: { id: true, urn: true, name: true, organizationId: true, ownerUserId: true },
    orderBy: { id: 'asc' },
  }) : [];
  const licensed = await activeAppInstallLicenseIdsForAgent(ctx.db, agentId, apps.map(a => a.id));
  const eligible = apps.filter(a => licensed.has(a.id));
  // A caller that names an App and finds it unavailable is refused, unless the door has refusals of its own (startChat's).
  if (ctx.appId && !eligible.length && opts.refuseUnavailable === false) return null;
  if (ctx.appId && !eligible.length) throw new GraphQLError('The selected App is unavailable.', { extensions: { code: 'FORBIDDEN' } });
  if (eligible.length > 1) throw new GraphQLError('Select an App before continuing.', {
    extensions: { code: 'APP_SELECTION_REQUIRED', eligibleApps: eligible.map(({ id, urn, name }) => ({ id, urn, name })) },
  });
  return eligible[0] ?? null;
}
