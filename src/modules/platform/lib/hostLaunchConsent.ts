/**
 * amalit-server#8996 (S5 of #1880): a person's standing permission for one host of one App to start the workers they hold
 * with no personal token on that host (Holger, QME A: "the one-time ticket, plus a standing permission the holder gave
 * that computer"). The launch grant is the ticket; this is the permission. `redeemLaunchGrant` binds on the holder's
 * behalf only under a live one, and the credential it answers names the giving it came from.
 *
 * One giving per row (Victor's FIT delta 3): a withdrawal is final, and giving it again is a new row, so no credential of
 * an earlier giving comes back. Ends: the person takes it back (`withdrawn`, which also ends the sessions started under
 * it and their credentials, FIT delta 2), the host leaves the App (`host-removed`), the person may no longer hold the
 * App's workers (`holder-may-not-hold`), the App is uninstalled (`app-uninstalled`).
 *
 * Which sessions a withdrawal ends (amalit-server#9019 item 1): every session that any credential EVER issued under the
 * permission belongs to, whether or not that credential is still live (a credential already revoked for another reason
 * still names its session), and only those whose `ended_at` is still NULL (an end that came first stands). This is the
 * reading of "the sessions started under it": the sessions the permission started, not only the ones still holding a live
 * credential.
 *
 * Lock order: the permission row first, after only the authority anchors. A withdrawal takes it FOR UPDATE, then the
 * sessions it ends, then their credentials (a session's end revokes its credential under the session's lock, in that
 * order, `revoke_worker_session_credentials_on_end`). A redemption and a credential's in-transaction check take it FOR
 * SHARE before any other row, so either one waits for the other whole. The other ends (host removed, access lost, App
 * uninstalled) write the permission alone: the credential's check reads the permission on every request, so a credential
 * under it is refused from then on, and is stamped where it is found.
 *
 * When the credential is stamped (amalit-server#9019 item 5): a withdrawal ends its credentials in its own transaction
 * (`revoked_at` set, `lineage-withdrawn`). The other three ends (host removed, access lost, App uninstalled) write only the
 * permission, so a credential issued under it is refused on its very next request (its check reads the permission) but keeps
 * `revoked_at` NULL until a request finds it. A count of `revoked_at IS NULL` over-reads for those: count a credential live
 * only when its permission is live too.
 */
import { Prisma } from '../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { appsHolderMayNotHold, mayHoldWorkerOfApp, type WorkerSessionCredentialEnd } from './workerSessionCredential.js';

/** Why a permission was withdrawn. Closed set, the same as `chk_host_launch_consent_shape`'s. */
/** Why a permission ended. Closed set, the same as `chk_host_launch_consent_shape`'s; `access-ended` is End access (#9637). */
export type HostLaunchConsentEnd = 'withdrawn' | 'host-removed' | 'holder-may-not-hold' | 'app-uninstalled' | 'access-ended';

export type HostLaunchConsentRow = Prisma.HostLaunchConsentGetPayload<Record<string, never>>;

/** The live permission of this person for this host of this App, locked FOR SHARE (the redemption's read), or null. */
export async function lockLiveHostLaunchConsent(
  tx: Prisma.TransactionClient, key: { appId: string; hostId: string; holderUserId: string },
): Promise<string | null> {
  const [row] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM host_launch_consents
    WHERE app_id = ${key.appId} AND host_id = ${key.hostId} AND holder_user_id = ${key.holderUserId} AND withdrawn_at IS NULL
    FOR SHARE`;
  return row?.id ?? null;
}

/** Is this giving still live? Locked FOR SHARE when `lock`, so a withdrawal is ordered against the caller's decision. */
export async function hostLaunchConsentLive(tx: Prisma.TransactionClient | Context['db'], consentId: string, lock: boolean): Promise<boolean> {
  const rows = lock
    ? await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM host_launch_consents WHERE id = ${consentId} AND withdrawn_at IS NULL FOR SHARE`
    : await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM host_launch_consents WHERE id = ${consentId} AND withdrawn_at IS NULL`;
  return rows.length === 1;
}

/**
 * Give the permission, in the caller's authorized transaction (the App's anchors and the person's held, so a loss of the
 * App commits wholly before or after it). The caller has checked that the host is live in the App. A live one is
 * answered as it is: giving twice is not two givings. Refused (null) when the person may not hold the App's workers.
 */
export async function giveHostLaunchConsent(
  tx: Prisma.TransactionClient, txCtx: ContextBase, app: { id: string; organizationId: string | null; ownerUserId: string | null }, hostId: string,
): Promise<HostLaunchConsentRow | null> {
  const holderUserId = txCtx.userId!;
  // `txCtx` is the authorized transaction's context: its `db` is `tx`.
  if (!(await mayHoldWorkerOfApp(txCtx, app))) return null;
  const live = await tx.hostLaunchConsent.findFirst({ where: { appId: app.id, hostId, holderUserId, withdrawnAt: null } });
  if (live) return live;
  return tx.hostLaunchConsent.create({ data: { appId: app.id, hostId, holderUserId } });
}

/**
 * The person takes their permission back: final. In this one transaction it is withdrawn, the credentials issued under it
 * end (`lineage-withdrawn`) and the sessions they belong to end. Returns the ids of the sessions ended here, for the caller
 * to evict once it commits, or null when the row is not this person's or was already withdrawn (unchanged).
 */
export async function withdrawHostLaunchConsent(
  tx: Prisma.TransactionClient, consentId: string, holderUserId: string,
): Promise<{ row: HostLaunchConsentRow; endedSessionIds: string[] } | null> {
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM host_launch_consents WHERE id = ${consentId} AND holder_user_id = ${holderUserId} AND withdrawn_at IS NULL FOR UPDATE`;
  if (!locked) return null;
  const now = new Date();
  const row = await tx.hostLaunchConsent.update({ where: { id: consentId }, data: { withdrawnAt: now, withdrawnReason: 'withdrawn' } });
  // The sessions first, then their credentials: the order a session's own end takes them in (Diego, second seat F1).
  const issued = await tx.$queryRaw<Array<{ session_id: string }>>`
    SELECT DISTINCT session_id FROM worker_session_credentials WHERE lineage_launch_consent_id = ${consentId}`;
  const sessionIds = issued.map((r) => r.session_id);
  if (sessionIds.length > 0) await tx.$queryRaw`SELECT id FROM sessions WHERE id = ANY(${sessionIds}) ORDER BY id FOR UPDATE`;
  await endCredentialsOfConsents(tx, [consentId], now);
  const endedSessionIds = await endSessionsStartedUnder(tx, sessionIds, now);
  return { row, endedSessionIds };
}

/**
 * Every live permission for this host of this App ends with it (`host-removed`); a credential issued under one is refused
 * from then on (its check reads the permission). The sessions are the removal's own business (it refuses while one is
 * open unless forced). Call it right after the host row is locked, before the host's operations are touched: a redemption
 * takes the permission before the operation.
 */
export async function endHostLaunchConsentsOfHost(tx: Prisma.TransactionClient, appId: string, hostId: string): Promise<number> {
  const live = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM host_launch_consents WHERE app_id = ${appId} AND host_id = ${hostId} AND withdrawn_at IS NULL ORDER BY id FOR UPDATE`;
  return endConsents(tx, live.map((r) => r.id), 'host-removed');
}

/** The App was uninstalled in this transaction: every live permission of it ends (`app-uninstalled`). */
export async function endHostLaunchConsentsOfApp(tx: Prisma.TransactionClient, appId: string): Promise<number> {
  const live = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM host_launch_consents WHERE app_id = ${appId} AND withdrawn_at IS NULL ORDER BY id FOR UPDATE`;
  return endConsents(tx, live.map((r) => r.id), 'app-uninstalled');
}

/**
 * The person's access was just reduced in this transaction: every live permission of theirs for an App whose workers they
 * may no longer hold ends (`holder-may-not-hold`), judged as `endCredentialsHolderMayNotHold` judges their credentials,
 * under the same conditions (its caller excludes a concurrent giving by the anchors it holds exclusively).
 */
export async function endHostLaunchConsentsHolderMayNotHold(
  tx: Prisma.TransactionClient, holderUserId: string, scope: { appId?: string; organizationId?: string } = {},
): Promise<number> {
  const live = await tx.hostLaunchConsent.findMany({
    where: { holderUserId, withdrawnAt: null, ...(scope.appId ? { appId: scope.appId } : {}) },
    select: { id: true, appId: true },
    orderBy: { id: 'asc' },
  });
  if (live.length === 0) return 0;
  const lost = await appsHolderMayNotHold(tx, holderUserId, live.map((c) => c.appId), scope.organizationId);
  const ids = live.filter((c) => lost.has(c.appId)).map((c) => c.id);
  if (ids.length === 0) return 0;
  await tx.$queryRaw`SELECT id FROM host_launch_consents WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
  return endConsents(tx, ids, 'holder-may-not-hold');
}

/**
 * amalit-server#9637 (End access): every live permission of this person, in every App and for every host, ends
 * (`access-ended`); a credential issued under one is refused from then on (its check reads the permission), and a launch or
 * relaunch grant cannot be redeemed (redeeming takes a live permission). Final, as a withdrawal is: the person gives a new one
 * after a new sign-in. The worker sessions stay open. The caller holds the person's authority anchor exclusively, which a
 * giving holds shared. Returns how many ended.
 */
export async function endHostLaunchConsentsOfHolder(tx: Prisma.TransactionClient, holderUserId: string): Promise<number> {
  const live = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM host_launch_consents WHERE holder_user_id = ${holderUserId} AND withdrawn_at IS NULL ORDER BY id FOR UPDATE`;
  return endConsents(tx, live.map((r) => r.id), 'access-ended');
}

/** The caller's own permissions, newest first: what there is to take back (FIT delta 5). */
export async function listOwnHostLaunchConsents(db: Context['db'], holderUserId: string, limit: number, skip = 0) {
  return db.hostLaunchConsent.findMany({
    where: { holderUserId },
    orderBy: [{ givenAt: 'desc' }, { id: 'desc' }],
    take: limit,
    skip,
    include: { app: { select: { urn: true } } },
  });
}

/** #9341: how many permissions the caller has given, withdrawn ones included: the `total` of the page of the same list. */
export async function countOwnHostLaunchConsents(db: Context['db'], holderUserId: string): Promise<number> {
  return db.hostLaunchConsent.count({ where: { holderUserId } });
}

async function endConsents(tx: Prisma.TransactionClient, ids: string[], reason: Exclude<HostLaunchConsentEnd, 'withdrawn'>): Promise<number> {
  if (ids.length === 0) return 0;
  const now = new Date();
  const { count } = await tx.hostLaunchConsent.updateMany({ where: { id: { in: ids }, withdrawnAt: null }, data: { withdrawnAt: now, withdrawnReason: reason } });
  return count;
}

/** The live credentials issued under these givings end (`lineage-withdrawn`), locked in id order, after their sessions. */
async function endCredentialsOfConsents(tx: Prisma.TransactionClient, consentIds: string[], now: Date): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM worker_session_credentials
    WHERE lineage_launch_consent_id = ANY(${consentIds}) AND revoked_at IS NULL ORDER BY id FOR UPDATE`;
  if (rows.length === 0) return;
  const reason: WorkerSessionCredentialEnd = 'lineage-withdrawn';
  await tx.workerSessionCredential.updateMany({
    where: { id: { in: rows.map((r) => r.id) }, revokedAt: null },
    data: { revokedAt: now, revokedReason: reason },
  });
}

/**
 * End these sessions (QME: taking the permission back "also ends the sessions started under it"). A guarded update on
 * `endedAt: null`, so an end that came first stands; a summary the driver wrote is kept. Returns those ended here.
 */
async function endSessionsStartedUnder(tx: Prisma.TransactionClient, sessionIds: string[], now: Date): Promise<string[]> {
  if (sessionIds.length === 0) return [];
  const open = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM sessions WHERE id = ANY(${sessionIds}) AND ended_at IS NULL ORDER BY id FOR UPDATE`;
  const ids = open.map((r) => r.id);
  if (ids.length === 0) return [];
  await tx.session.updateMany({ where: { id: { in: ids }, endedAt: null, summary: null }, data: { summary: 'ended: the host launch permission it was started under was withdrawn' } });
  await tx.session.updateMany({ where: { id: { in: ids }, endedAt: null }, data: { endedAt: now, endReason: 'ended' } });
  return ids;
}
