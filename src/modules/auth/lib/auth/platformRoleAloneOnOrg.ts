/**
 * #7261 (cor:acl:010:01, "An admin never lets themselves in", QLY = A): is the platform role this caller's ONLY claim on the
 * organization? Then they may add or move people for others, but may not make themselves a member or change their own
 * role there, by any door: `addOrgMember`, `updateOrgMember` and `acceptInvitation` of an invitation they issued. The
 * organization-App counterpart is `managesOnlyByPlatformRole` (#7044, `platform/lib/auth/appManagement.ts`); a refusal
 * here has the shape of the door's own gate, `authorizationDenied()`, the answer a caller with no claim gets.
 *
 * True for a person acting as themselves (a user, no impersonation) who holds the platform ADMIN or OWNER role and has no
 * LIVE membership of the organization at ADMIN or OWNER. A member at a lower role is in the same position: the platform
 * role is what lets them manage, and raising their own role would hand them access they did not have. False for everyone
 * else: an organization ADMIN or OWNER (who may also be a platform admin) keeps today's behaviour in full, and so does a
 * caller without the platform role (the role gate decides them as before).
 *
 * Pass a transaction context (`txCtx`) to decide on the live roles and memberships; the request's roles come from the token.
 */
import type { AuthRequestBase } from './authRequest.js';
import { LIVE_ORG_MEMBERSHIP } from './liveOrgMembership.js';
import { isPlatformAdmin } from './platformRole.js';

export async function managesOrgOnlyByPlatformRole(ctx: Pick<AuthRequestBase, 'db' | 'userId' | 'impersonation' | 'roles'>, orgId: string): Promise<boolean> {
  if (!ctx.userId || ctx.impersonation || !isPlatformAdmin(ctx)) return false;
  const own = await ctx.db.orgMember.findFirst({
    where: { organizationId: orgId, userId: ctx.userId, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] } },
    select: { userId: true },
  });
  return own === null;
}
