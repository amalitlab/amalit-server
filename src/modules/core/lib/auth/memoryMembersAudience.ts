import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';

/** The slice of the GraphQL Context the member-list audience reads. */
export interface MemoryMembersAudienceContext {
  userId?: string;
  roles?: string[];
  impersonation?: unknown;
  clientId?: string | null;
  appKeyId?: string;
  db: Pick<PrismaClient, 'memoryMember' | 'orgMember'>;
}

/**
 * #6784 (cor:dmo:060:07, cor:acl:010:01; Holger's ruling QAA = A, 2026-12-13): who may see a group memory's member
 * list. ONE audience predicate, used by `Memory.members` and by `Query.memoryMembers`, so the two reads cannot drift on who is
 * in it. `Query.memoryMembers` adds `canReadMemoryRecord` on the member and platform-admin arms (see `memoryMembersArm`):
 *  - a platform ADMIN or OWNER;
 *  - a current member of the memory, in any role;
 *  - a live ADMIN or OWNER of the live organization that owns the memory (`LIVE_ORG_MEMBERSHIP`), acting as a
 *    person's own credential: an impersonation, an App key and a run are refused this arm (kept by the coordinator on
 *    #6813; proposed, not ruled by Holger, on `Query.memoryMembers` and on `Memory.members` alike).
 * A user-owned memory (no organization) has no organization arm. The caller checks the memory is group-class.
 */
export type MemoryMembersArm = 'platform-admin' | 'member' | 'org-admin';

/**
 * The arm of the audience that admits the caller, or null. A surface with no record gate in front of it (the top-level
 * `Query.memoryMembers`) must also apply `canReadMemoryRecord` for every arm but 'org-admin': a member's own row does
 * not bound an impersonation to the one organization it may see into (#3595).
 */
export async function memoryMembersArm(
  ctx: MemoryMembersAudienceContext,
  memory: { id: string; organizationId: string | null },
): Promise<MemoryMembersArm | null> {
  if (ctx.roles?.includes('ADMIN') === true || ctx.roles?.includes('OWNER') === true) return 'platform-admin';
  if (!ctx.userId) return null;
  const self = await ctx.db.memoryMember.findUnique({
    where: { memoryId_userId: { memoryId: memory.id, userId: ctx.userId } },
    select: { userId: true },
  });
  if (self) return 'member';
  if (!memory.organizationId) return null;
  if (ctx.impersonation || ctx.appKeyId || isRunPrincipal(ctx)) return null;
  const orgMember = await ctx.db.orgMember.findFirst({
    where: { organizationId: memory.organizationId, userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP },
    select: { role: true },
  });
  return orgMember?.role === 'ADMIN' || orgMember?.role === 'OWNER' ? 'org-admin' : null;
}

export async function canListMemoryMembers(
  ctx: MemoryMembersAudienceContext,
  memory: { id: string; organizationId: string | null },
): Promise<boolean> {
  return (await memoryMembersArm(ctx, memory)) !== null;
}
