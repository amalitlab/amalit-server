/**
 * #6779: the live memberships of the Users one request resolves, read together.
 *
 * `User.organizationMemberships` used to run one `orgMember.findMany` per User, so a list page of N Users cost N
 * membership queries (measured at page 100: 100 queries, +72.6 ms and 93% of the page). The field's own gate (who may
 * read whose memberships) is still decided per User, by the resolver, BEFORE it asks this loader: only a User whose
 * memberships the caller may see ever reaches it. This function does not decide visibility.
 *
 * The Users asked for in one tick are read with one membership query (`userId IN (...)`, the same live-membership predicate
 * and the same `createdAt`, `id` order as before) and one organization query (without the members, which `Organization.members` loads when asked), and each
 * gets its own rows, in that order. The batch is scoped to one request
 * context object (a WeakMap key): a context copy (a transaction's) batches on its own, and nothing is kept between
 * requests, so a membership changed between two requests is never served stale.
 */
import { Prisma } from '../../../../generated/prisma/index.js';
import type { AuthRequest } from './authRequest.js';
import { LIVE_ORG_MEMBERSHIP } from './liveOrgMembership.js';

/** A membership with its organization row. The organization's members are not preloaded: `Organization.members` loads them when asked. */
export type UserMembershipRow = Prisma.OrgMemberGetPayload<{ include: { organization: true } }>;

interface Batch {
  waiting: Map<string, Promise<UserMembershipRow[]>>;
  resolvers: Map<string, { resolve: (rows: UserMembershipRow[]) => void; reject: (e: unknown) => void }>;
}

const open = new WeakMap<object, Batch>();

async function flush(ctx: AuthRequest, batch: Batch): Promise<void> {
  const resolvers = batch.resolvers;
  try {
    const memberships = await ctx.db.orgMember.findMany({
      where: { userId: { in: [...resolvers.keys()] }, ...LIVE_ORG_MEMBERSHIP },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    // Each organization is read once, however many of the page's Users belong to it. Its members are not preloaded: that
    // preload (every member with its user, for every membership row) was most of the field's cost, and a client that
    // asks for `organization { members }` gets them from `Organization.members`.
    const organizations = new Map(
      (
        await ctx.db.organization.findMany({
          where: { id: { in: [...new Set(memberships.map((m) => m.organizationId))] }, deletedAt: null },
        })
      ).map((o) => [o.id, o]),
    );
    const rows: UserMembershipRow[] = [];
    for (const m of memberships) {
      const organization = organizations.get(m.organizationId);
      if (organization) rows.push({ ...m, organization });
    }
    const byUser = new Map<string, UserMembershipRow[]>();
    for (const row of rows) {
      const list = byUser.get(row.userId);
      if (list) list.push(row);
      else byUser.set(row.userId, [row]);
    }
    for (const [userId, r] of resolvers) r.resolve(byUser.get(userId) ?? []);
  } catch (e) {
    for (const r of resolvers.values()) r.reject(e);
  }
}

/** The live memberships of `userId`, read with the other Users asked for in the same tick of this request. */
export function loadUserOrganizationMemberships(ctx: AuthRequest, userId: string): Promise<UserMembershipRow[]> {
  let batch = open.get(ctx);
  if (!batch) {
    const fresh: Batch = { waiting: new Map(), resolvers: new Map() };
    batch = fresh;
    open.set(ctx, fresh);
    // After every resolver that is ready in this tick has asked: the batch closes, so a later ask opens a new one.
    setImmediate(() => {
      open.delete(ctx);
      void flush(ctx, fresh);
    });
  }
  const known = batch.waiting.get(userId);
  if (known) return known;
  const promise = new Promise<UserMembershipRow[]>((resolve, reject) => batch!.resolvers.set(userId, { resolve, reject }));
  batch.waiting.set(userId, promise);
  return promise;
}
