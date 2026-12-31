/**
 * amalit-server#9637 — "End access" (QAQZ = a, Holger 2026-12-30; rule text proposed as
 * hrn:node:hadronmemory.com:specs:cor:aut:020:04, not yet confirmed): a platform administrator ends every sign-in and key a
 * person has now, for good, and keeps the account. The person can sign in again and make new keys.
 *
 * What it ends, in one transaction with its audit record (both commit, or neither):
 * - sign-in tokens: the account's access number (`users.access_epoch`) goes up by one, and every place that accepts a sign-in
 *   token refuses one that carries a lower number (`signInTokenEnded`); the sign-ins with a row (`sign_ins`) end too;
 * - unused sign-in links and codes and client approvals: email sign-in links are spent, login handoff codes, OAuth
 *   authorization codes, pending email sign-ins and fresh-sign-in legs are removed;
 * - the person's API keys, also those of connected (OAuth) clients: revoked, not deleted;
 * - the person's worker session credentials (`lineage-withdrawn`: what they were issued from is withdrawn);
 * - sessions in which the person acts as someone else (impersonation): ended;
 * - the keys of Apps the person owns: revoked.
 * Each is refused from the next request on, an open MCP connection included (every request on it presents its credential
 * again).
 *
 * What it leaves: the account and its content, passkeys and linked sign-ins (only the owner may revoke a passkey,
 * cor:aut:040:08), other people's access, and the keys of an organization's Apps; those this person made are listed in the
 * answer, for someone to check. Scheduled runs and webhooks are not stopped (open for Holger; proposed as for a registry
 * suspension, QAQU).
 *
 * Concurrency: the person's authority anchor (and each owned App's) is held exclusively, so a writer that holds it shared and
 * re-reads its caller in the transaction (`readLiveContext`, which judges the access number too) either committed before, and
 * what it made is ended here, or runs after and is refused. A sign-in that read the account before this commits signs a
 * token with the old number, which is refused on its first request.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { forbiddenError, notFoundError } from '../../../../shared/lib/refusals.js';
import { retryOnSerializationFailure } from '../../../../shared/lib/serializableRetry.js';
import { AuthoritySnapshotStale, lockAuthorityAnchorsMixed, type AuthorityAnchor } from '../../../auth/lib/auth/authorityAnchors.js';
import type { WorkerSessionCredentialEnd } from '../../lib/workerSessionCredential.js';

/** How many of each kind one End access ended. The audit row carries the same numbers. */
export interface AccessEndCounts {
  apiKeys: number;
  connectedClientKeys: number;
  workerCredentials: number;
  ownedAppKeys: number;
  signIns: number;
  pendingSignIns: number;
  impersonations: number;
}

/** A key of an organization's App that the person made: left live, listed so that someone can check it. No secret. */
export interface OrganizationAppKeyToCheck {
  keyId: string;
  keyPreview: string;
  label: string | null;
  appId: string;
  organizationId: string;
  createdAt: Date;
}

export interface EndUserAccessResult {
  recordId: string;
  userId: string;
  accessEpoch: number;
  ended: AccessEndCounts;
  organizationAppKeysToCheck: OrganizationAppKeyToCheck[];
}

/** The `sign_ins.end_reason` End access writes. */
export const ACCESS_ENDED_SIGN_IN_REASON = 'access-ended';

/** The Apps the person owns, sorted: their anchors are taken, and the set is compared again under them. */
async function ownedAppIds(client: Pick<PrismaClient, 'app'> | Prisma.TransactionClient, userId: string): Promise<string[]> {
  return (await client.app.findMany({ where: { ownerUserId: userId }, select: { id: true } })).map((a) => a.id).sort();
}

/**
 * Ends the access of `targetUserId`, as `actorUserId`, who must be a platform administrator (judged again here, under the
 * anchors). The caller has already judged the request (a person on a fresh sign-in) and the reason (trimmed, 1 to 500).
 * A target with no live account is NOT_FOUND. A repeated call ends what there is (often nothing) and is recorded again.
 */
export async function endUserAccess(
  db: PrismaClient, args: { actorUserId: string; targetUserId: string; reason: string },
): Promise<EndUserAccessResult> {
  const { actorUserId, targetUserId, reason } = args;
  const recordId = generateId();
  return retryOnSerializationFailure(async () => {
    const appIds = await ownedAppIds(db, targetUserId);
    return db.$transaction(async (tx) => {
      const exclusive: AuthorityAnchor[] = [{ kind: 'user', id: targetUserId }, ...appIds.map((id) => ({ kind: 'app' as const, id }))];
      await lockAuthorityAnchorsMixed(tx, [{ kind: 'user', id: actorUserId }], exclusive);
      // An App the person came to own while this waited has no anchor held: start again with it.
      const fresh = await ownedAppIds(tx, targetUserId);
      if (fresh.length !== appIds.length || fresh.some((id, i) => id !== appIds[i])) throw new AuthoritySnapshotStale();

      const [actor] = await tx.$queryRaw<Array<{ roles: string[]; deleted_at: Date | null }>>`
        SELECT roles::text[] AS roles, deleted_at FROM users WHERE id = ${actorUserId} FOR SHARE`;
      if (!actor || actor.deleted_at || !actor.roles.some((r) => r === 'ADMIN' || r === 'OWNER')) throw forbiddenError();

      const [target] = await tx.$queryRaw<Array<{ email: string | null }>>`
        SELECT email FROM users WHERE id = ${targetUserId} AND deleted_at IS NULL FOR UPDATE`;
      if (!target) throw notFoundError('USER_NOT_FOUND', 'User not found');
      const [{ access_epoch: accessEpoch }] = await tx.$queryRaw<Array<{ access_epoch: number }>>`
        UPDATE users SET access_epoch = access_epoch + 1 WHERE id = ${targetUserId} RETURNING access_epoch`;
      const now = new Date();

      // API keys, a connected client's counted apart. Revoked, never deleted: the audit keeps them.
      const live = await tx.userApiKey.findMany({ where: { userId: targetUserId, revokedAt: null }, select: { id: true, issuedVia: true } });
      const connected = live.filter((k) => k.issuedVia?.startsWith('oauth:')).length;
      const { count: keysRevoked } = await tx.userApiKey.updateMany({ where: { userId: targetUserId, revokedAt: null }, data: { revokedAt: now } });

      // Worker session credentials: locked in id order, as every door that ends them takes them.
      const creds = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM worker_session_credentials WHERE holder_user_id = ${targetUserId} AND revoked_at IS NULL ORDER BY id FOR UPDATE`;
      const credentialEnd: WorkerSessionCredentialEnd = 'lineage-withdrawn';
      const { count: workerCredentials } = creds.length === 0 ? { count: 0 } : await tx.workerSessionCredential.updateMany({
        where: { id: { in: creds.map((c) => c.id) }, revokedAt: null }, data: { revokedAt: now, revokedReason: credentialEnd },
      });

      const { count: ownedAppKeys } = appIds.length === 0 ? { count: 0 } : await tx.appKey.updateMany({
        where: { appId: { in: appIds }, revokedAt: null }, data: { revokedAt: now },
      });

      const { count: signIns } = await tx.signIn.updateMany({
        where: { userId: targetUserId, endedAt: null }, data: { endedAt: now, endReason: ACCESS_ENDED_SIGN_IN_REASON },
      });

      // Unused sign-in links, codes and client approvals: none of them may give access afterwards.
      const pending = [
        (await tx.authHandoffCode.deleteMany({ where: { userId: targetUserId, redeemedAt: null } })).count,
        (await tx.authCode.deleteMany({ where: { userId: targetUserId, redeemedAt: null } })).count,
        (await tx.pendingEmailSignIn.deleteMany({ where: { userId: targetUserId, completedAt: null } })).count,
        (await tx.freshSignIn.deleteMany({ where: { userId: targetUserId, consumedAt: null } })).count,
        target.email
          ? (await tx.emailVerificationToken.updateMany({ where: { email: target.email, usedAt: null }, data: { usedAt: now } })).count
          : 0,
      ].reduce((a, b) => a + b, 0);

      const { count: impersonations } = await tx.impersonationSession.updateMany({
        where: { adminUserId: targetUserId, endedAt: null }, data: { endedAt: now, endedBy: actorUserId },
      });

      const orgKeys = await tx.appKey.findMany({
        where: { createdBy: targetUserId, revokedAt: null, app: { organizationId: { not: null } } },
        select: { id: true, keyPreview: true, label: true, appId: true, createdAt: true, app: { select: { organizationId: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      const ended: AccessEndCounts = {
        apiKeys: keysRevoked - connected, connectedClientKeys: connected, workerCredentials, ownedAppKeys, signIns,
        pendingSignIns: pending, impersonations,
      };
      await tx.userAccessEndAudit.create({
        data: { id: recordId, actorUserId, targetUserId, reason, accessEpoch, ...ended, organizationAppKeysListed: orgKeys.length, createdAt: now },
      });
      // The notice: the address encrypted, never the reason. With no address there is no one to tell.
      const email = target.email?.trim();
      await tx.userAccessEndNotice.create({
        data: { auditId: recordId, status: email ? 'PENDING' : 'UNAVAILABLE', recipientCiphertext: email ? encryptToken(email) : null },
      });
      return {
        recordId, userId: targetUserId, accessEpoch, ended,
        organizationAppKeysToCheck: orgKeys.map((k) => ({
          keyId: k.id, keyPreview: k.keyPreview, label: k.label, appId: k.appId, organizationId: k.app.organizationId!, createdAt: k.createdAt,
        })),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  });
}
