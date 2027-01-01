/**
 * amalit-server#9637 — "End access" (QAQZ = a, Holger 2026-12-30; rule text proposed as
 * hrn:node:hadronmemory.com:specs:cor:aut:020:05, not yet confirmed): a platform administrator ends every sign-in and key a
 * person has now, for good, and keeps the account. The person can sign in again and make new keys.
 *
 * The rule (Victor's amendment, Proposed): after End access, nothing made earlier can give the person's access back; only a
 * new sign-in can.
 *
 * What it ends, in one transaction with its audit record (both commit, or neither):
 * - sign-in tokens: the account's access number (`users.access_epoch`) goes up by one, and every place that accepts a sign-in
 *   token refuses one that carries a lower number (`signInTokenEnded`); the sign-ins with a row (`sign_ins`) end too;
 * - unused sign-in links and codes and client approvals: email sign-in links are spent, login handoff codes, OAuth
 *   authorization codes, pending email sign-ins and fresh-sign-in legs are removed;
 * - the person's API keys, also those of connected (OAuth) clients: revoked, not deleted;
 * - the person's worker session credentials (`lineage-withdrawn`: what they were issued from is withdrawn);
 * - sessions in which the person acts as someone else (impersonation): ended;
 * - the keys of Apps the person owns: revoked;
 * - the person's host launch permissions, in every App and for every host (`access-ended`; the worker sessions stay open);
 * - half-finished acts that would give access back without a new sign-in (Victor's amendment, issue comment 8248417235): started
 *   add-a-sign-in legs and passkey registrations, waiting passkey confirmations, unspent merge approvals naming the person.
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
import { retryOnSerializationFailure } from '../../../../shared/lib/serializableRetry.js';
import { AuthoritySnapshotStale, lockAuthorityAnchorsMixed, type AuthorityAnchor } from '../../../auth/lib/auth/authorityAnchors.js';
import { assertLivePlatformAdmin, endPersonAccessInAuth, recordAccessEnd, type AccessEndCounts } from '../../../auth/lib/signIns/endAccess.js';
import { endHostLaunchConsentsOfHolder } from '../../lib/hostLaunchConsent.js';
import type { WorkerSessionCredentialEnd } from '../../lib/workerSessionCredential.js';

export type { AccessEndCounts };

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

/** The Apps the person owns, sorted: their anchors are taken, and the set is compared again under them. */
async function ownedAppIds(client: Pick<PrismaClient, 'app'> | Prisma.TransactionClient, userId: string): Promise<string[]> {
  return (await client.app.findMany({ where: { ownerUserId: userId }, select: { id: true } })).map((a) => a.id).sort();
}

/**
 * Ends the access of `targetUserId`, as `actorUserId`, who must be a platform administrator (judged again here, under the
 * anchors). The caller has already judged the request (a person on a fresh sign-in) and the reason (trimmed, 1 to 500).
 * A target with no live account is USER_NOT_FOUND. A repeated call ends what there is (often nothing) and is recorded again.
 */
export async function endUserAccess(
  db: PrismaClient,
  args: {
    actorUserId: string; targetUserId: string; reason: string;
    /**
     * The post-commit delivery of the committed notice, injected (amalit-server#9839, BLIND F7): the door passes the real pass of
     * the notice sender, a test its own (a stub sender, or nothing). Started after the commit and not awaited. It replaces a skip keyed on the test environment, which left the
     * post-commit send unexercised in every test. Best effort: a failure is logged and the recurring loop resumes the notice.
     */
    deliverNotices: (db: PrismaClient) => Promise<unknown>;
  },
): Promise<EndUserAccessResult> {
  const { actorUserId, targetUserId, reason, deliverNotices } = args;
  const recordId = generateId();
  const result = await retryOnSerializationFailure(async () => {
    const appIds = await ownedAppIds(db, targetUserId);
    return db.$transaction(async (tx) => {
      const exclusive: AuthorityAnchor[] = [{ kind: 'user', id: targetUserId }, ...appIds.map((id) => ({ kind: 'app' as const, id }))];
      await lockAuthorityAnchorsMixed(tx, [{ kind: 'user', id: actorUserId }], exclusive);
      // An App the person came to own while this waited has no anchor held: start again with it.
      const fresh = await ownedAppIds(tx, targetUserId);
      if (fresh.length !== appIds.length || fresh.some((id, i) => id !== appIds[i])) throw new AuthoritySnapshotStale();
      await assertLivePlatformAdmin(tx, actorUserId);
      const now = new Date();

      // `auth`'s part first: the account row is locked and its access number goes up before anything else is ended.
      const person = await endPersonAccessInAuth(tx, { targetUserId, actorUserId, now });

      // The permissions before the credentials: a relaunch takes the permission before it issues one.
      const hostLaunchPermissions = await endHostLaunchConsentsOfHolder(tx, targetUserId);
      // Worker session credentials: locked in id order, as every door that ends them takes them. The sessions stay open.
      const creds = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM worker_session_credentials WHERE holder_user_id = ${targetUserId} AND revoked_at IS NULL ORDER BY id FOR UPDATE`;
      const credentialEnd: WorkerSessionCredentialEnd = 'lineage-withdrawn';
      const { count: workerCredentials } = creds.length === 0 ? { count: 0 } : await tx.workerSessionCredential.updateMany({
        where: { id: { in: creds.map((c) => c.id) }, revokedAt: null }, data: { revokedAt: now, revokedReason: credentialEnd },
      });

      const { count: ownedAppKeys } = appIds.length === 0 ? { count: 0 } : await tx.appKey.updateMany({
        where: { appId: { in: appIds }, revokedAt: null }, data: { revokedAt: now },
      });

      const orgKeys = await tx.appKey.findMany({
        where: { createdBy: targetUserId, revokedAt: null, app: { organizationId: { not: null } } },
        select: { id: true, keyPreview: true, label: true, appId: true, createdAt: true, app: { select: { organizationId: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      const ended: AccessEndCounts = {
        apiKeys: person.apiKeys, connectedClientKeys: person.connectedClientKeys, workerCredentials, hostLaunchPermissions,
        ownedAppKeys, signIns: person.signIns, pendingSignIns: person.pendingSignIns, pendingActs: person.pendingActs,
        impersonations: person.impersonations,
      };
      await recordAccessEnd(tx, {
        recordId, actorUserId, targetUserId, reason, accessEpoch: person.accessEpoch, email: person.email,
        counts: { ...ended, organizationAppKeysListed: orgKeys.length }, now,
      });
      return {
        recordId, userId: targetUserId, accessEpoch: person.accessEpoch, ended,
        organizationAppKeysToCheck: orgKeys.map((k) => ({
          keyId: k.id, keyPreview: k.keyPreview, label: k.label, appId: k.appId, organizationId: k.app.organizationId!, createdAt: k.createdAt,
        })),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  });
  deliverNoticesAfterCommit(deliverNotices, db);
  return result;
}

/** The one tag the post-commit delivery logs under, at every door (End access, suspend, lift). */
export const POST_COMMIT_NOTICE_TAG = '[user-access-end-notice] post-commit send failed:';

/**
 * The committed notice goes to the sender now, best effort; the recurring loop resumes anything this misses (amalit-server#9979: one wrapper
 * for the three doors, which used to deliver from different layers under two tags). Not awaited: the pass sends every PENDING notice (up to
 * 100, one by one), and a slow or hung mail provider must not hold the administrator's answer. `Promise.resolve().then` also turns a
 * synchronous throw of the delivery into a logged failure, not a failed mutation after the commit.
 */
export function deliverNoticesAfterCommit(deliverNotices: (db: PrismaClient) => Promise<unknown>, db: PrismaClient): void {
  void Promise.resolve().then(() => deliverNotices(db)).catch((err) => {
    console.error(POST_COMMIT_NOTICE_TAG, err);
  });
}
