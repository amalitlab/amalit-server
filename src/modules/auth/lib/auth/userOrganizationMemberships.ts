/**
 * #6779: the live memberships of the Users one request resolves, read together.
 *
 * `User.organizationMemberships` used to run one `orgMember.findMany` per User, so a list page of N Users cost N
 * membership queries and N copies of each organization's member list (measured at page 100: 100 queries, +72.6 ms and
 * 93% of the page). The field's gate (who may read whose memberships) is still decided per User, by the resolver,
 * BEFORE it asks this loader: only a User whose memberships the caller may see ever reaches it. Nothing here decides
 * visibility.
 *
 * The Users asked for in one tick of a request are read with one membership query (`userId IN (...)`, the same
 * live-membership predicate and `createdAt`, `id` order as before) and one organization query. An organization's
 * members are not preloaded with it (`ORG_OWN_INCLUDE` holds only `members`, and loading it for every membership row
 * was most of the cost): each organization carries `members` as a function, which GraphQL's default field resolver calls
 * only when a client selects `organization { members }`, and which reads the members of every organization selected in
 * that tick with one query, in the same shape `ORG_OWN_INCLUDE` gives (live, with the user, in creation order). The
 * field resolver on `Organization` reads no roster of its own: a door that returns an organization without `members`
 * fails on that field rather than reading a roster nobody checked. A door whose own gate has passed attaches the same
 * function with `attachOrganizationMembers` (#8588).
 *
 * A batch is scoped to the request context object (the WeakMap key) and closes after the tick, so a later request, or a
 * later part of the same request, reads again and never sees a stale row. A context copy (a transaction's) batches on
 * its own.
 *
 * What "the same tick" assumes: every resolver that is ready asks before the batch is flushed (`setImmediate`, after the
 * microtasks). The gate reads the database at most once per request context (the session row, for a caller with a
 * session id), and the Users waiting on that one answer go on together. Users that still arrive in different ticks cost
 * the saving, never correctness: each batch answers every User that asked it.
 */
import { Prisma } from '../../../../generated/prisma/index.js';
import { ORG_OWN_INCLUDE } from '../../api/graphql/schema/orgInclude.js';
import type { AuthRequest } from './authRequest.js';
import { isClosedOrganization } from './closedOrganization.js';
import { LIVE_ORG_MEMBERSHIP } from './liveOrgMembership.js';

type OrganizationRow = Prisma.OrganizationGetPayload<object>;
type MemberRow = Prisma.OrgMemberGetPayload<{ include: { user: true } }>;
/** An organization as the field returns it: the row, and `members` read on demand with the others of the tick. */
export type UserMembershipOrganization = OrganizationRow & { members: () => Promise<MemberRow[]> };
export type UserMembershipRow = Prisma.OrgMemberGetPayload<object> & { organization: UserMembershipOrganization };

/** Asks of one tick, answered together by `load`; a failed read rejects every ask of that tick. */
function perTickBatcher<V>(load: (ctx: AuthRequest, keys: string[]) => Promise<Map<string, V>>, empty: () => V) {
  const open = new WeakMap<object, Map<string, { promise: Promise<V>; settle: (v: Map<string, V>) => void; fail: (e: unknown) => void }>>();
  return (ctx: AuthRequest, key: string): Promise<V> => {
    let asks = open.get(ctx);
    if (!asks) {
      const batch = new Map<string, { promise: Promise<V>; settle: (v: Map<string, V>) => void; fail: (e: unknown) => void }>();
      asks = batch;
      open.set(ctx, batch);
      setImmediate(() => {
        open.delete(ctx);
        load(ctx, [...batch.keys()]).then(
          (answers) => batch.forEach((ask, k) => ask.settle(answers)),
          (e: unknown) => batch.forEach((ask) => ask.fail(e)),
        );
      });
    }
    const known = asks.get(key);
    if (known) return known.promise;
    let settle!: (v: Map<string, V>) => void;
    let fail!: (e: unknown) => void;
    const promise = new Promise<V>((resolve, reject) => {
      settle = (answers) => resolve(answers.get(key) ?? empty());
      fail = reject;
    });
    asks.set(key, { promise, settle, fail });
    return promise;
  };
}

const membersOf = perTickBatcher<MemberRow[]>(async (ctx, organizationIds) => {
  // A relation read, like the include it replaces: the members of an organization the field already returned.
  const rows = await ctx.db.organization.findMany({
    where: { id: { in: organizationIds } },
    select: { id: true, members: ORG_OWN_INCLUDE.members },
  });
  return new Map(rows.map((o) => [o.id, o.members]));
}, () => []);

const membershipsOf = perTickBatcher<UserMembershipRow[]>(async (ctx, userIds) => {
  const memberships = await ctx.db.orgMember.findMany({
    where: { userId: { in: userIds }, ...LIVE_ORG_MEMBERSHIP },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const organizations = new Map(
    (await ctx.db.organization.findMany({ where: { id: { in: [...new Set(memberships.map((m) => m.organizationId))] }, deletedAt: null } })).map(
      (o): [string, UserMembershipOrganization] => [o.id, { ...o, members: () => membersOf(ctx, o.id) }],
    ),
  );
  const byUser = new Map<string, UserMembershipRow[]>();
  for (const m of memberships) {
    const organization = organizations.get(m.organizationId);
    if (!organization) continue;
    byUser.set(m.userId, [...(byUser.get(m.userId) ?? []), { ...m, organization }]);
  }
  return byUser;
}, () => []);

/**
 * #8588 (cor:acl:110:02): `row` with its `members` read on demand, in the shape `ORG_OWN_INCLUDE` gives, with the other
 * organizations of the tick. Call it only AFTER the door's own read gate for this organization has passed for this caller:
 * it decides nothing about who may see the roster (`Organization.members` still answers an App key or a userless caller with
 * an empty list, and `OrgMember.role` judges each role). Nothing is read unless a client selects `members`.
 */
export function attachOrganizationMembers<T extends { id: string }>(ctx: AuthRequest, row: T): T & { members: () => Promise<MemberRow[]> } {
  // #8619: a closed projection (cor:acl:110:02 S3) means the door's gate refused this caller, so attaching a roster to it is a
  // door bug. It fails loudly here instead of relying on `Organization.members` to answer the closed row with an empty list.
  if (isClosedOrganization(row)) throw new Error('attachOrganizationMembers: a roster attached to an organization closed to this caller (#8619).');
  return { ...row, members: () => membersOf(ctx, row.id) };
}

/** The live memberships of `userId`, read with the other Users asked for in the same tick of this request. */
export function loadUserOrganizationMemberships(ctx: AuthRequest, userId: string): Promise<UserMembershipRow[]> {
  return membershipsOf(ctx, userId);
}
