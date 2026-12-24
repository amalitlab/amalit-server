/**
 * The nested-Agent read gates: who may read an Agent that is reached through another entity's field, where the outer
 * query authorized a different entity
 * (hrn:node:hadronmemory.com:hadron-server:findings:broadening-read-gate-leaks-nested-objects).
 *
 * `readableNestedAgent` is the gate for one Agent row: a field that returns an Agent passes the row through it.
 * `directReadableAgentFilter` is the Prisma filter that matches `Query.agent`'s read gate for a user credential: use
 * it to read Agents in one query. A pure App key and a platform admin take `readableNestedAgent` instead, row by
 * row: the filter cannot express an App's live install and licence, and it leaves out other users' own Agents,
 * which a platform admin may read.
 */
import { GraphQLError } from 'graphql';
import { requireAgentAccess, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { getMemberOrgIds } from '../../../../auth/lib/auth/memberOrgIds.js';
import { isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';
import { credentialIsNarrowed, credentialReachesAgent } from '../../../../core/lib/auth/credentialReach.js';
import { sessionCredentialAgentWhere } from '../../../lib/auth/sessionCredentialReach.js';

export async function directReadableAgentFilter(ctx: Context): Promise<Record<string, unknown>> {
  const live = { deletedAt: null };
  const or: Record<string, unknown>[] = [{ visibility: 'PUBLIC' }];
  // Query.agent applies strict user ownership before its org/admin branch.
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) {
    or.push({ ownerUserId: null }, ...(!ctx.impersonation && ctx.userId ? [{ ownerUserId: ctx.userId }] : []));
  } else if (ctx.userId) {
    const orgIds = await getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId, ctx.membershipReadsCache);
    if (orgIds.length > 0) or.push({ organizationId: { in: orgIds } });
    if (!ctx.impersonation) or.push({ ownerUserId: ctx.userId });
  }
  // hadron-internal#203 (cor:dmo:050:12): a worker session's credential keeps, of those, the PUBLIC Agents and the ones of
  // its own App's owner or installed in a live App of that owner (`agentRowReadable`'s narrowing, as a filter).
  if (credentialIsNarrowed(ctx)) {
    const reach = ctx.workerCredential?.id ? await sessionCredentialAgentWhere(ctx.db, ctx.workerCredential.id) : null;
    return { ...live, AND: [{ OR: or }, { OR: [{ visibility: 'PUBLIC' }, ...(reach ? [reach] : [])] }] };
  }
  return { ...live, OR: or };
}

export type NestedAgentRow = {
  id: string;
  deletedAt: Date | null;
  visibility: string;
  organizationId: string | null;
  ownerUserId: string | null;
};

/** Match the Agent read gate, including the App credential's installed-Agent authority. */
export async function readableNestedAgent<T extends NestedAgentRow>(ctx: Context, agent: T | null | undefined): Promise<T | null> {
  if (!agent || agent.deletedAt) return null;
  if (agent.visibility === 'PUBLIC') return agent;
  if (ctx.appId && !ctx.userId && !ctx.impersonation) {
    // The join can outlive a revoked or expired grant. Reuse the live
    // install+license predicate that gates App-key session memory scope.
    // hadron-internal#203: narrowed after this arm too (defence in depth: a worker session's credential carries its
    // holder's userId, so it does not take this arm).
    if (await isAgentInstalledAndLicensed(ctx.db, ctx.appId, agent.id)) return (await credentialReachesAgent(ctx.db, ctx, agent)) ? agent : null;
  }
  try {
    await requireAgentAccess(ctx, agent, 'READER');
  } catch (error) {
    if (error instanceof GraphQLError && error.extensions.code === 'FORBIDDEN') return null;
    throw error;
  }
  // hadron-internal#203 (cor:dmo:050:12): as `agentRowReadable`, a worker session's credential keeps only the Agents of
  // its own App's owner or installed in a live App of that owner.
  return (await credentialReachesAgent(ctx.db, ctx, agent)) ? agent : null;
}
