/**
 * #6293: the caller's own live organization memberships, read once per request where the request allows it.
 *
 * The memo is a property of the request context (`Context.membershipReadsCache`), so it is never shared between
 * callers, requests or database clients, and `withoutRequestCaches` strips it from every transaction-time copy. It
 * exists only while a GraphQL QUERY operation executes (`requestReadCachesPlugin`): a mutation can change a membership
 * and answer in the same request, so it reads the database every time, as before (cor:acl:090:02, cor:acl:040:01).
 */
import type { PrismaClient, Role } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from './liveOrgMembership.js';

export type MembershipRow = { organizationId: string; role: Role };
/** Keyed by user AND impersonation restriction: a narrowed read never answers an unnarrowed one. */
export type MembershipReads = Map<string, Promise<MembershipRow[]>>;

export function liveMembershipsOf(
  db: Pick<PrismaClient, 'orgMember'>,
  userId: string,
  restrictToOrgId: string | undefined,
  memo: MembershipReads | undefined,
): Promise<MembershipRow[]> {
  // Prisma DROPS an `undefined` filter, so a missing userId would read every membership. Fail closed.
  if (!userId) return Promise.resolve([]);
  const read = () => db.orgMember.findMany({
    where: { userId, ...LIVE_ORG_MEMBERSHIP, ...(restrictToOrgId ? { organizationId: restrictToOrgId } : {}) },
    select: { organizationId: true, role: true },
  });
  if (!memo) return read();
  const key = JSON.stringify([userId, restrictToOrgId ?? null]);
  let pending = memo.get(key);
  if (!pending) {
    pending = read();
    memo.set(key, pending);
    // A failed read is not an answer: the next gate reads again, as it did without the memo.
    pending.catch(() => memo.delete(key));
  }
  return pending;
}
