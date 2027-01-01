/**
 * amalit-server#9738 (Suspend on this server; QAQZ = a, Holger 2026-12-30): a platform administrator suspends a person on
 * this server, and lifts it. While it holds, everything the person does here is refused with 403 `ACCOUNT_SUSPENDED`: every
 * credential #9623's check judges (`isSuspendedHere`, which reads `users.local_suspended_at` with the row each door already
 * reads) and every new sign-in (`assertMayStartSignIn`). It also holds on an island and under the registry policy `ignore`:
 * it is this server's own decision. A mark of its own: the registry's suspension neither sets nor lifts it, and the reverse.
 *
 * Nothing is ended or revoked: the same credentials work again after the lift. Passkeys and linked sign-ins stay.
 *
 * The act holds the person's authority anchor exclusively and the administrator's shared, as End access does, so a write
 * that judges its caller again under the anchors (`readLiveContext`) either committed before or sees the mark.
 *
 * The last live administrator cannot be suspended (`LAST_PLATFORM_ADMIN`). "Live" is an account that is not deleted, holds
 * ADMIN or OWNER and is not suspended (here, or by the registry where that blocks). The administrators' rows are locked in id order before anything else, so two
 * administrators suspending each other at once are judged one after the other, and one of them is refused.
 *
 * The record (act `suspend` or `lift`) and the change commit together or not at all, with a notice to the person that
 * carries no reason. A second suspension of a suspended person (or a lift of one who is not) changes nothing and is recorded,
 * with no notice.
 */
import { GraphQLError } from 'graphql';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { toNaiveUtc } from '../../../../shared/lib/naiveUtc.js';
import { notFoundError } from '../../../../shared/lib/refusals.js';
import { retryOnSerializationFailure } from '../../../../shared/lib/serializableRetry.js';
import { lockAuthorityAnchorsMixed } from '../../lib/auth/authorityAnchors.js';
import { isSuspendedHere } from '../../lib/registry/credentialSuspension.js';
import { assertLivePlatformAdmin, NO_ACCESS_END_COUNTS, recordAccessEnd } from '../../lib/signIns/endAccess.js';

export interface UserSuspensionResult {
  recordId: string;
  userId: string;
  /** When the suspension began; null after a lift. */
  suspendedAt: Date | null;
  /** False when the call found the account already as asked (suspended, or not suspended): nothing changed, it is recorded. */
  changed: boolean;
}

/** The refusal of a suspension that would leave this server without a live administrator. */
export function lastPlatformAdminError(): GraphQLError {
  return new GraphQLError('The last administrator of this server cannot be suspended.', { extensions: { code: 'LAST_PLATFORM_ADMIN' } });
}

/**
 * Suspends (`suspend: true`) or lifts (`suspend: false`) the person `targetUserId` on this server. The caller has judged the
 * request (a person on a fresh sign-in, a platform administrator) and the reason (trimmed, 1 to 500). A target with no live
 * account is USER_NOT_FOUND.
 */
export async function setUserSuspendedHere(
  db: PrismaClient, args: { actorUserId: string; targetUserId: string; reason: string; suspend: boolean },
): Promise<UserSuspensionResult> {
  const { actorUserId, targetUserId, reason, suspend } = args;
  const recordId = generateId();
  return retryOnSerializationFailure(() => db.$transaction(async (tx) => {
    await lockAuthorityAnchorsMixed(tx, [{ kind: 'user', id: actorUserId }], [{ kind: 'user', id: targetUserId }]);
    // The administrators' rows first, in id order (the actor's among them), so concurrent suspensions queue here.
    const admins = await tx.$queryRaw<Array<{ id: string; local_suspended_at: Date | null; registry_suspended_at: Date | null }>>`
      SELECT id, local_suspended_at, registry_suspended_at FROM users
      WHERE deleted_at IS NULL AND roles::text[] && ARRAY['ADMIN', 'OWNER']::text[]
      ORDER BY id FOR UPDATE`;
    await assertLivePlatformAdmin(tx, actorUserId);
    const [target] = await tx.$queryRaw<Array<{ email: string | null; access_epoch: number; local_suspended_at: Date | null }>>`
      SELECT email, access_epoch, local_suspended_at FROM users WHERE id = ${targetUserId} AND deleted_at IS NULL FOR UPDATE`;
    if (!target) throw notFoundError('USER_NOT_FOUND', 'User not found');

    const now = new Date();
    const wasSuspended = target.local_suspended_at !== null;
    const changed = suspend !== wasSuspended;
    // Live: neither mark refuses them here (the registry's only where a suspension blocks), as `isSuspendedHere` judges.
    const live = (a: (typeof admins)[number]) =>
      !isSuspendedHere({ localSuspendedAt: a.local_suspended_at, registrySuspendedAt: a.registry_suspended_at });
    if (suspend && changed && admins.some((a) => a.id === targetUserId)
      && !admins.some((a) => a.id !== targetUserId && live(a))) {
      throw lastPlatformAdminError();
    }
    const suspendedAt = suspend ? (target.local_suspended_at ?? now) : null;
    if (changed) {
      // The columns are `timestamp` without a zone: bind naive UTC text, as Prisma's own writes store them. A JS Date binds as
      // `timestamptz` and would be converted through the session's zone (findings:prisma-naive-timestamp-raw-sql).
      const at = suspendedAt ? toNaiveUtc(suspendedAt) : null;
      await tx.$executeRaw`UPDATE users SET local_suspended_at = ${at}::timestamp, updated_at = ${toNaiveUtc(now)}::timestamp WHERE id = ${targetUserId}`;
    }
    await recordAccessEnd(tx, {
      recordId, act: suspend ? 'suspend' : 'lift', actorUserId, targetUserId, reason, accessEpoch: target.access_epoch,
      email: target.email, counts: NO_ACCESS_END_COUNTS, now,
      // A call that changed nothing tells the person nothing: "your account is suspended" again, or "lifted" of an
      // account that was never suspended, would be untrue.
      notify: changed,
    });
    return { recordId, userId: targetUserId, suspendedAt, changed };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }));
}
