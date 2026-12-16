import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';

/** The slice of the GraphQL Context the member-list audience reads. */
export interface MemoryMembersAudienceContext {
  userId?: string;
  roles?: string[];
  impersonation?: unknown;
  clientId?: string | null;
  appKeyId?: string;
  db: {
    memoryMember: { findUnique(args: { where: { memoryId_userId: { memoryId: string; userId: string } }; select: { userId: true } }): Promise<unknown> };
    orgMember: { findFirst(args: { where: Record<string, unknown>; select: { role: true } }): Promise<{ role: string } | null> };
  };
}

/**
 * #6784 (cor:dmo:060:07, cor:acl:010:01; Holger's ruling QAA = A, 2026-12-13): who may see a group memory's member
 * list. ONE predicate, used by `Memory.members` and by `Query.memoryMembers`, so the two reads cannot drift:
 *  - a platform ADMIN or OWNER;
 *  - a current member of the memory, in any role;
 *  - a live ADMIN or OWNER of the live organization that owns the memory (`LIVE_ORG_MEMBERSHIP`), acting as a
 *    person's own credential: an impersonation, an App key and a run are refused this arm (proposed, not ruled).
 * A user-owned memory (no organization) has no organization arm. The caller checks the memory is group-class.
 */
export async function canListMemoryMembers(
  ctx: MemoryMembersAudienceContext,
  memory: { id: string; organizationId: string | null },
): Promise<boolean> {
  if (ctx.roles?.includes('ADMIN') === true || ctx.roles?.includes('OWNER') === true) return true;
  if (!ctx.userId) return false;
  const self = await ctx.db.memoryMember.findUnique({
    where: { memoryId_userId: { memoryId: memory.id, userId: ctx.userId } },
    select: { userId: true },
  });
  if (self) return true;
  if (!memory.organizationId) return false;
  if (ctx.impersonation || ctx.appKeyId || isRunPrincipal(ctx)) return false;
  const orgMember = await ctx.db.orgMember.findFirst({
    where: { organizationId: memory.organizationId, userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP },
    select: { role: true },
  });
  return orgMember?.role === 'ADMIN' || orgMember?.role === 'OWNER';
}
