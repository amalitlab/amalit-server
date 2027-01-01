/**
 * amalit-server#9637 (End access; QAQZ = a): `endUserAccess` and its records, `userAccessEndRecords`. The act is
 * `controller/operations/endUserAccess.ts`; this file holds the doors.
 */
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireFreshPortalPerson } from '../../../../auth/lib/auth/freshPortalSignIn.js';
import { isPlatformAdmin } from '../../../../auth/lib/auth/platformRole.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { setUserSuspendedHere } from '../../../../auth/controller/operations/suspendUserHere.js';
import { processUserAccessEndNotices } from '../../../../auth/jobs/sendUserDeletionNotices.js';
import { endUserAccess, type AccessEndCounts } from '../../../controller/operations/endUserAccess.js';

const forbidden = () => new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });

/** The reason of an End access: trimmed, 1 to 500 code points (as an administrator's account deletion takes). */
function auditReason(reason: string | null | undefined, what = 'end an account\'s access'): string {
  const trimmed = (reason ?? '').trim();
  const length = [...trimmed].length;
  if (length < 1 || length > 500) {
    throw new GraphQLError(`A reason of 1-500 characters is required to ${what}.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  return trimmed;
}

/**
 * amalit-server#9738: suspend on this server, or lift it. The doors are endUserAccess's, in its order, so a refused caller
 * learns nothing about the account. The administrator role (and that the administrator is not suspended) is judged again
 * under the act's locks.
 */
async function suspensionDoor(
  deliverNotices: (db: PrismaClient) => Promise<unknown>, name: string, userRef: string, reason: string, ctx: Context, suspend: boolean,
) {
  if (!ctx.userId) throw new GraphQLError(`${name} requires an authenticated user`, { extensions: { code: 'UNAUTHENTICATED' } });
  const actorUserId = await requireFreshPortalPerson(ctx);
  if (!isPlatformAdmin(ctx)) throw forbidden();
  const trimmed = auditReason(reason, suspend ? 'suspend an account' : 'lift a suspension');
  const { id: targetUserId } = await resolveUserRef(ctx.db, userRef);
  const result = await setUserSuspendedHere(ctx.db, { actorUserId, targetUserId, reason: trimmed, suspend });
  // The committed notice goes to the sender now, best effort; the recurring loop resumes anything this misses.
  void deliverNotices(ctx.db).catch((err) => { console.error('[user-suspension-notice] post-commit send failed:', err); });
  return result;
}

/**
 * The door, with its post-commit delivery of the notice injected (amalit-server#9839, BLIND F7). The server's own is
 * {@link endUserAccessMutations}; a test builds one with a stub sender or none.
 */
export const createEndUserAccessMutations = (deliverNotices: (db: PrismaClient) => Promise<unknown>) => ({
  /**
   * The doors, in order: a user (UNAUTHENTICATED for an App key), a person on a fresh portal sign-in
   * (`requireFreshPortalPerson`, as `deleteUser`: no API key, App, session, worker, run or impersonation, a sign-in at most
   * ten minutes old), then a platform administrator. Everything before this point is judged without reading `userRef`, and a
   * non-administrator gets one FORBIDDEN whatever the account is, so no refused caller learns whether it exists. The
   * reason is judged after that. The administrator role is judged again under the act's locks.
   */
  endUserAccess: async (_: unknown, { userRef, reason }: { userRef: string; reason: string }, ctx: Context) => {
    if (!ctx.userId) throw new GraphQLError('endUserAccess requires an authenticated user', { extensions: { code: 'UNAUTHENTICATED' } });
    const actorUserId = await requireFreshPortalPerson(ctx);
    if (!isPlatformAdmin(ctx)) throw forbidden();
    const trimmed = auditReason(reason);
    const { id: targetUserId } = await resolveUserRef(ctx.db, userRef);
    return endUserAccess(ctx.db, { actorUserId, targetUserId, reason: trimmed, deliverNotices });
  },
  suspendUserHere: (_: unknown, { userRef, reason }: { userRef: string; reason: string }, ctx: Context) =>
    suspensionDoor(deliverNotices, 'suspendUserHere', userRef, reason, ctx, true),
  liftUserSuspensionHere: (_: unknown, { userRef, reason }: { userRef: string; reason: string }, ctx: Context) =>
    suspensionDoor(deliverNotices, 'liftUserSuspensionHere', userRef, reason, ctx, false),
});

/** The server's door: the real pass of the notice sender runs after the commit. */
export const endUserAccessMutations = createEndUserAccessMutations((db) => processUserAccessEndNotices(db));


const MAX_RECORDS = 200;

export const endUserAccessQueries = {
  /** Platform administrators, as a person: no App, session, worker credential, run or impersonation. */
  userAccessEndRecords: async (
    _: unknown, args: { userRef?: string | null; first?: number | null; skip?: number | null }, ctx: Context,
  ) => {
    if (!ctx.userId || !isPlatformAdmin(ctx) || ctx.appId || ctx.appKeyId || ctx.sessionId || ctx.sessionBindingRefused
      || ctx.impersonation || ctx.workerCredential || isRunPrincipal(ctx)) throw forbidden();
    const take = Math.min(Math.max(args.first ?? 50, 0), MAX_RECORDS);
    const skip = Math.max(args.skip ?? 0, 0);
    // A deleted account no longer resolves by its ref; its records stay, so its id still finds them (platform
    // administrators only, so the fallback answers no one who may not ask).
    const targetUserId = args.userRef != null
      ? await resolveUserRef(ctx.db, args.userRef).then((u) => u.id, (e: unknown) => {
        if (!(e instanceof UserNotFoundError)) throw e;
        return args.userRef!.trim();
      })
      : undefined;
    const rows = await ctx.db.userAccessEndAudit.findMany({
      where: targetUserId ? { targetUserId } : {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take, skip,
      include: { notice: { select: { status: true } }, suspensionNotice: { select: { status: true } } },
    });
    return rows.map((r) => {
      const ended: AccessEndCounts = {
        apiKeys: r.apiKeys, connectedClientKeys: r.connectedClientKeys, workerCredentials: r.workerCredentials,
        hostLaunchPermissions: r.hostLaunchPermissions, ownedAppKeys: r.ownedAppKeys, signIns: r.signIns,
        pendingSignIns: r.pendingSignIns, pendingActs: r.pendingActs, impersonations: r.impersonations,
      };
      return {
        id: r.id, act: r.act, actorUserId: r.actorUserId, userId: r.targetUserId, reason: r.reason, accessEpoch: r.accessEpoch, ended,
        organizationAppKeysListed: r.organizationAppKeysListed, noticeStatus: (r.notice ?? r.suspensionNotice)?.status ?? 'UNAVAILABLE', createdAt: r.createdAt,
      };
    });
  },
};
