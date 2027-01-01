/**
 * #1631 PR3 (cor:aut:040:05): the owner's own passkey records. Reading them needs no ceremony (only registering and
 * revoking do, cor:aut:040:02 and 040:08), but only the owner sees them, the cancel record included: an App key, even
 * one acting for the owner, and an impersonation session get nothing. Dark with the registration switch (#1895,
 * `deploymentSchema`).
 */
import { GraphQLError } from 'graphql';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

/** The refusals of `myPasskeys` and `myPasskeysPage`, judged before any passkey is read (#9341). */
function requireOwnPasskeyCaller(ctx: AuthRequest): string {
  if (!ctx.userId || ctx.appId) {
    throw new GraphQLError('myPasskeys requires the owner\'s own user credential.', { extensions: { code: 'UNAUTHENTICATED' } });
  }
  if (ctx.impersonation) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  return ctx.userId;
}

/** The filter and order both fields read: the owner's rows, newest first, `id` last so the order is total. */
const PASSKEY_ORDER = [{ registeredAt: 'desc' as const }, { id: 'desc' as const }];

type PasskeyRow = Awaited<ReturnType<AuthRequest['db']['passkeyCredential']['findMany']>>[number];

function passkeyView(r: PasskeyRow) {
  return {
    // No credential id and no cancel IP/UA over a bearer (Rook §10, #1631 6325976373): an agent holding the bearer
    // could spend each credential's sign-in budget, or learn where the canceller was. The proved revoke page has them.
    id: r.id,
    label: r.label,
    transports: r.transports,
    backupEligible: r.backupEligible,
    backedUp: r.backedUp,
    registeredAt: r.registeredAt,
    lastUsedAt: r.lastUsedAt,
    revokedAt: r.revokedAt,
    window: r.windowEndsAt
      ? { endsAt: r.windowEndsAt, endedAt: r.windowEndedAt, outcome: r.windowOutcome, registrationMethod: r.registrationMethod }
      : null,
    cancel: r.cancelledAt ? { at: r.cancelledAt } : null,
  };
}

export const passkeyQueries = {
  myPasskeys: async (_: unknown, __: unknown, ctx: AuthRequest) => {
    const ownerId = requireOwnPasskeyCaller(ctx);
    const rows = await ctx.db.passkeyCredential.findMany({ where: { ownerId }, orderBy: PASSKEY_ORDER });
    return rows.map(passkeyView);
  },

  /**
   * #9341 (#2213 S5, cor:api:120:04): `myPasskeys` as a page. The same two refusals, judged before any passkey is
   * read; the same rows in the same order, with the real total (the owner's passkeys, the revoked ones included).
   */
  myPasskeysPage: async (_: unknown, a: { limit?: number | null; offset?: number | null }, ctx: AuthRequest) => {
    const ownerId = requireOwnPasskeyCaller(ctx);
    const { take, skip } = pageArgs(a);
    const where = { ownerId };
    const [total, rows] = await Promise.all([
      ctx.db.passkeyCredential.count({ where }),
      take === 0 ? Promise.resolve([]) : ctx.db.passkeyCredential.findMany({ where, orderBy: PASSKEY_ORDER, take, skip }),
    ]);
    return pageEnvelope(rows.map(passkeyView), total, skip);
  },
};
