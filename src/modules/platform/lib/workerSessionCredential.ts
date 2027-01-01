/**
 * #1880 (S1, server slice of #6369): a worker session's credential. Issued when a person binds a session by hand to a
 * worker they hold, stored hashed, returned once, and live only while the session, the hold it was issued under, the
 * holder's standing in the App and the person's credential it descends from all still stand.
 *
 * The rule is the draft hrn:node:hadronmemory.com:hadron-dev-team-shared:spec-drafts:aut:020:worker-session-credential
 * (Holger, QGH A and QMC to QMI, all A; not yet cited). Its end conditions are QMH: the session ends, the worker
 * changes hands, the holder loses access to the App, or what it was issued from is withdrawn. A login that only
 * expires does not end it.
 *
 * ACCEPTED ONLY WHERE THE SWITCH IS ON (S3). {@link acceptWorkerSessionCredential} fills `auth`'s slot
 * `checkWorkerSessionCredential`: it is what the token step asks on every presentation, and it answers "not live" while
 * `WORKER_SESSION_CREDENTIAL_ENABLED` is off. {@link checkWorkerSessionCredential} is the liveness check inside it.
 * The first switch-on ends every credential issued before it ({@link recordCredentialSwitchOn}).
 *
 * Losing access to the App ends it for good, even when nobody used it in between and access came back (S2b; Holger,
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:questions:QNB, answer B). A check cannot see a loss that was undone
 * before it ran, so every door that takes access away ends the credential in its own transaction:
 * {@link endCredentialsHolderMayNotHold} and {@link endCredentialsOfApp}.
 *
 * ISSUED AGAIN ONLY IF IT WAS LOST (S6, #8997; QMF A): {@link reissueWorkerSessionCredential} rotates a session's credential
 * when its holder, as a person, says it was lost. A credential that ended for good is not lost, and is never issued again.
 */
import { createHash, randomBytes } from 'crypto';
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';
import { AuthStoreBusyError } from '../../auth/lib/authStoreBusy.js';
import { AuthoritySnapshotStale } from '../../auth/lib/auth/authorityAnchors.js';
import { withoutPlatformRole } from '../../auth/lib/auth/platformRole.js';
import { WORKER_SESSION_CREDENTIAL_PREFIX } from '../../auth/middleware/auth.js';
import type { WorkerSessionCredentialAnswer } from '../../auth/needs.js';
import { isRunPrincipal } from '../../auth/lib/auth/runPrincipal.js';
import type { Context, ContextBase } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from './auth/appParticipantRead.js';
import { endHostLaunchConsentsHolderMayNotHold, endHostLaunchConsentsOfApp, hostLaunchConsentLive } from './hostLaunchConsent.js';
import { managesApp } from './auth/appManagement.js';
import { DEFAULT_SESSION_DORMANCY_DAYS, isSessionDormant, loadLastEventBySession } from './sessionActivity.js';

const RAW_PATTERN = /^hdr_wsc_[0-9a-f]{64}$/;

import type { DbClient as Db } from '../../../shared/integrations/db/dbClient.js';

/** What the person's own credential on the bind was, so that "withdrawn" can be told apart from "expired" (QMH). */
export type WorkerSessionCredentialLineage =
  | { kind: 'user-api-key'; userApiKeyId: string; signInId: string | null }
  | { kind: 'sign-in'; signInId: string }
  | { kind: 'token' }
  /** amalit-server#8996: a launch redeemed under a host launch permission; that giving is what can be withdrawn. */
  | { kind: 'launch-consent'; consentId: string };

/** Why a credential is not live. Closed set, the same as `chk_worker_session_credential_shape`'s. */
export type WorkerSessionCredentialEnd =
  | 'session-ended' | 'session-deleted' | 'session-expired' | 'session-rebound' | 'worker-retired' | 'hold-changed'
  | 'holder-deleted' | 'holder-may-not-hold' | 'lineage-withdrawn' | 'issued-before-switch-on' | 'rotated';

export type WorkerSessionCredentialCheck =
  | {
    live: true;
    credential: {
      id: string; sessionId: string; workerId: string; appId: string; holderUserId: string;
      /** amalit-server#9623: the holder's registry suspension flag, read with the holder's row; `auth` judges it. */
      holderRegistrySuspendedAt: Date | null;
      /** amalit-server#9738: the holder's own-server suspension mark, read with the same row. */
      holderLocalSuspendedAt: Date | null;
    };
  }
  | { live: false; reason: WorkerSessionCredentialEnd | 'unknown' };

export function hashWorkerSessionCredential(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * The lineage of the PERSON's own credential on this request, or null when no person stands behind the request as
 * themselves: no user, an impersonation, an App key, or a headless run (which carries its person's user id but is not
 * that person binding by hand). Null means the bind issues no credential.
 */
export function bindLineageOf(
  ctx: Pick<Context, 'userId' | 'impersonation' | 'appKeyId' | 'clientId' | 'apiKeyId' | 'signInId' | 'workerCredential'>,
): WorkerSessionCredentialLineage | null {
  // #7701 item 11: a worker session's credential is no person binding by hand either; it never earns a lineage (QMF).
  if (!ctx.userId || ctx.impersonation || ctx.appKeyId || ctx.workerCredential || isRunPrincipal(ctx)) return null;
  if (ctx.apiKeyId) return { kind: 'user-api-key', userApiKeyId: ctx.apiKeyId, signInId: ctx.signInId ?? null };
  if (ctx.signInId) return { kind: 'sign-in', signInId: ctx.signInId };
  return { kind: 'token' };
}

/**
 * Issue the credential of a session just bound, inside the bind's transaction, after the worker row is locked and the
 * hold is settled. Returns the raw value, which is never stored: the caller hands it back once.
 */
export async function issueWorkerSessionCredential(tx: Prisma.TransactionClient, args: {
  sessionId: string; workerId: string; appId: string; holderUserId: string; holdAt: Date | null;
  lineage: WorkerSessionCredentialLineage;
  /** `bind` (a hand bind), or `reissue` (a rotation, #8997). Closed set (CHECK). */
  issuedVia?: 'bind' | 'reissue' | 'relaunch';
}): Promise<string> {
  const raw = WORKER_SESSION_CREDENTIAL_PREFIX + randomBytes(32).toString('hex');
  const { lineage } = args;
  await tx.workerSessionCredential.create({
    data: {
      sessionId: args.sessionId,
      workerId: args.workerId,
      appId: args.appId,
      holderUserId: args.holderUserId,
      holdAt: args.holdAt,
      keyHash: hashWorkerSessionCredential(raw),
      keyPreview: raw.slice(-4),
      issuedVia: args.issuedVia ?? (lineage.kind === 'launch-consent' ? 'launch' : 'bind'),
      lineageKind: lineage.kind,
      lineageLaunchConsentId: lineage.kind === 'launch-consent' ? lineage.consentId : null,
      lineageUserApiKeyId: lineage.kind === 'user-api-key' ? lineage.userApiKeyId : null,
      lineageSignInId: lineage.kind === 'user-api-key' ? lineage.signInId : lineage.kind === 'sign-in' ? lineage.signInId : null,
    },
  });
  return raw;
}

/**
 * May this person hold workers of this App (hrn:node:hadronmemory.com:specs:cor:agt:020:09)? A participant, and on a
 * user-owned App its owner or whoever manages it (#1764). The one predicate a launch bind and a credential's liveness
 * both judge the holder by. `ctx` is the holder's: `db` (the transaction's, where there is one), `userId` and the
 * platform roles as the user row holds them now.
 */
export async function mayHoldWorkerOfApp(
  ctx: ContextBase,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  if (!(await isAppParticipant(ctx, app))) return false;
  return app.ownerUserId === null || ctx.userId === app.ownerUserId || (await managesApp(ctx, app, 'hold-worker'));
}

/** Why a free worker name may not be taken: see {@link whyNotTakeWorkerOfApp}. */
export type TakeWorkerRefusal = 'not-participant' | 'not-manager';

/**
 * Why this person may not TAKE a free worker name of this App, or null when they may (#7242: the one decision
 * {@link mayTakeWorkerOfApp} and `startSession` both ask, so the two cannot drift; `startSession` keeps a message of its own
 * for each reason). The platform role alone is no way in (#7044, QLY = A, hrn:node:hadronmemory.com:specs:cor:acl:010:01):
 * a name opens the worker's working memory, so the caller must take part in the App without that role.
 *   - `'not-participant'`: not the App's participant without the platform role.
 *   - `'not-manager'`: a participant of a USER-owned App who is neither its owner nor whoever manages it (#1764,
 *     hrn:node:hadronmemory.com:specs:cor:agt:020:09).
 * `ctx` is the holder's, `db` the transaction's where there is one.
 */
export async function whyNotTakeWorkerOfApp(
  ctx: Context,
  app: Parameters<typeof mayHoldWorkerOfApp>[1],
): Promise<TakeWorkerRefusal | null> {
  const asParticipant = withoutPlatformRole(ctx);
  if (!(await isAppParticipant(asParticipant, app))) return 'not-participant';
  if (app.ownerUserId !== null && ctx.userId !== app.ownerUserId && !(await managesApp(asParticipant, app, 'hold-worker'))) return 'not-manager';
  return null;
}

/**
 * May this person TAKE a free worker name of this App? As {@link mayHoldWorkerOfApp}, but the platform role alone is no
 * way in ({@link whyNotTakeWorkerOfApp}). Asked when a name is taken only: one already held stays held, and its credential
 * good, which is why {@link mayHoldWorkerOfApp} keeps the role.
 */
export async function mayTakeWorkerOfApp(ctx: Context, app: Parameters<typeof mayHoldWorkerOfApp>[1]): Promise<boolean> {
  return (await whyNotTakeWorkerOfApp(ctx, app)) === null;
}

/**
 * A person's access was just reduced in this transaction: end each live credential of a worker they may no longer hold
 * (#1880 S2b). One they may still hold, by whatever standing is left, stays live. `scope` narrows it to the Apps the
 * change can have reached. Returns how many it ended.
 *
 * Call it AFTER the write, so the judgment reads it, and as late as the door allows: the credential rows are locked here,
 * in id order. The caller must exclude two others until it commits: a bind that is issuing a credential for this person,
 * and another door that reduces their access (two doors that each still see the other's standing would both keep the
 * credential). The transaction must be READ COMMITTED, set explicitly because a deployment may default to another level, or
 * compare its snapshot first ({@link personAccessReduced}). The exclusive authority anchors of the person and of the App's owner do both; a door that holds them
 * shared must hold the row it changes, which such a bind holds FOR SHARE.
 */
export async function endCredentialsHolderMayNotHold(
  tx: Prisma.TransactionClient,
  holderUserId: string,
  scope: { appId?: string; organizationId?: string } = {},
): Promise<number> {
  // amalit-server#8996: the person's host launch permissions of such an App end with their standing, first (their lock order).
  await endHostLaunchConsentsHolderMayNotHold(tx, holderUserId, scope);
  const live = await tx.workerSessionCredential.findMany({
    where: { holderUserId, revokedAt: null, ...(scope.appId ? { appId: scope.appId } : {}) },
    select: { id: true, appId: true },
  });
  if (live.length === 0) return 0;
  const lost = await appsHolderMayNotHold(tx, holderUserId, live.map((c) => c.appId), scope.organizationId);
  return stampMayNotHold(tx, live.filter((c) => lost.has(c.appId)).map((c) => c.id));
}

/**
 * Of these Apps (narrowed to one organization when given), the ones whose workers this person may no longer hold, judged
 * on the transaction's view with their platform roles as the user row holds them now.
 */
export async function appsHolderMayNotHold(
  tx: Prisma.TransactionClient, holderUserId: string, appIds: string[], organizationId?: string,
): Promise<Set<string>> {
  const apps = await tx.app.findMany({
    where: { id: { in: [...new Set(appIds)] }, ...(organizationId ? { organizationId } : {}) },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  const holder = await tx.user.findUnique({ where: { id: holderUserId }, select: { roles: true } });
  const lost = new Set<string>();
  for (const app of apps) {
    const holderCtx = { db: tx, userId: holderUserId, roles: holder?.roles ?? [] } as unknown as Context;
    if (!(await mayHoldWorkerOfApp(holderCtx, app))) lost.add(app.id);
  }
  return lost;
}

/**
 * `auth`'s slot `personAccessReduced` (`auth/needs.ts`, #1880 S2b): an organization role or a platform role of this
 * person was just lowered or removed in the caller's transaction. `organizationId` null means a platform role. `db` is
 * null when the transaction is READ COMMITTED: it keeps no snapshot that could be stale, so nothing is compared.
 */
export async function personAccessReduced(
  tx: Prisma.TransactionClient, db: PrismaClient | null, userId: string, organizationId: string | null,
): Promise<void> {
  if (db) await assertHolderSnapshotFresh(tx, db, userId);
  await endCredentialsHolderMayNotHold(tx, userId, organizationId === null ? {} : { organizationId });
}

/**
 * A SERIALIZABLE door keeps the snapshot it took before it waited for the person's anchor. A credential issued, or an App
 * membership removed or lowered, while it waited is committed but invisible to it, and it would keep a credential it must
 * end. Compared with a read outside the transaction, under the exclusive anchor, so neither can change any more. A
 * credential that ended meanwhile is no reason to retry: its first end stands.
 */
async function assertHolderSnapshotFresh(tx: Prisma.TransactionClient, db: PrismaClient, userId: string): Promise<void> {
  const read = async (client: Db) => ({
    live: (await client.workerSessionCredential.findMany({ where: { holderUserId: userId, revokedAt: null }, select: { id: true } })).map((c) => c.id),
    memberships: (await client.appMember.findMany({ where: { userId }, select: { appId: true, role: true } })).map((m) => `${m.appId}:${m.role}`).sort().join(),
  });
  const seen = await read(tx);
  const fresh = await read(db);
  if (fresh.live.some((id) => !seen.live.includes(id)) || fresh.memberships !== seen.memberships) throw new AuthoritySnapshotStale();
}

/** The App was just uninstalled in this transaction: nobody may hold its workers, so every live credential ends (#1880 S2b). */
export async function endCredentialsOfApp(tx: Prisma.TransactionClient, appId: string): Promise<number> {
  // amalit-server#8996: and every host launch permission of it.
  await endHostLaunchConsentsOfApp(tx, appId);
  const live = await tx.workerSessionCredential.findMany({ where: { appId, revokedAt: null }, select: { id: true } });
  return stampMayNotHold(tx, live.map((c) => c.id));
}

/** Locked in id order, so two doors cannot deadlock on them. The first end stands: a row already ended is left as it is. */
async function stampMayNotHold(tx: Prisma.TransactionClient, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  await tx.$queryRaw`SELECT id FROM worker_session_credentials WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
  const reason: WorkerSessionCredentialEnd = 'holder-may-not-hold';
  const { count } = await tx.workerSessionCredential.updateMany({
    where: { id: { in: ids }, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return count;
}

/**
 * Is this raw credential live? Every condition is read as it stands now; a credential found ended for any reason is
 * stamped revoked with that reason, so its ending is final even when the condition later reverts (the holder regains
 * access). A value that is malformed or unknown is `unknown`, never a distinguishing answer.
 */
export async function checkWorkerSessionCredential(db: Db, raw: string, now: Date = new Date()): Promise<WorkerSessionCredentialCheck> {
  if (!RAW_PATTERN.test(raw)) return { live: false, reason: 'unknown' };
  const row = await db.workerSessionCredential.findUnique({ where: { keyHash: hashWorkerSessionCredential(raw) } });
  if (!row) return { live: false, reason: 'unknown' };
  if (row.revokedAt) return { live: false, reason: row.revokedReason as WorkerSessionCredentialEnd };
  const holder: HolderSeen = {};
  const ended = await findEndReason(db, row, now, false, holder);
  if (ended) {
    const stamped = await db.workerSessionCredential.updateMany({
      where: { id: row.id, revokedAt: null },
      data: { revokedAt: now, revokedReason: ended },
    });
    if (stamped.count === 1) return { live: false, reason: ended };
    // Another writer ended it first (a concurrent check, or the session-end trigger): its stamp is the one that stands,
    // so answer that reason, never the one judged here. A row deleted meanwhile went with its session.
    const settled = await db.workerSessionCredential.findUnique({ where: { id: row.id }, select: { revokedReason: true } });
    return { live: false, reason: (settled?.revokedReason as WorkerSessionCredentialEnd | undefined) ?? 'session-deleted' };
  }
  return {
    live: true,
    credential: {
      id: row.id, sessionId: row.sessionId, workerId: row.workerId, appId: row.appId, holderUserId: row.holderUserId,
      holderRegistrySuspendedAt: holder.registrySuspendedAt ?? null,
      holderLocalSuspendedAt: holder.localSuspendedAt ?? null,
    },
  };
}

/** The switch: ONLY the exact value `true`, read per call. `TRUE`, `1`, ` true` and every other value mean off. */
export function workerSessionCredentialEnabled(): boolean {
  return process.env.WORKER_SESSION_CREDENTIAL_ENABLED === 'true';
}

/** The one row of `worker_session_credential_switch_on`. */
const SWITCH_ON_ID = 'platform';

/**
 * Record that this platform accepts worker session credentials, and end every one issued before that moment (#1880, the
 * cut-off (b)): until the doors that take access away stamped the credential (S2b), a loss could go unrecorded, so none of
 * the earlier ones can be vouched for (QNB B). Once per platform, never per process: the row is written once and kept, so a
 * restart, a second replica, and a switch turned off and on again all find it and end nothing. Does nothing while the
 * switch is off.
 *
 * Which credentials are "before" is decided by a lock, not by comparing clocks: the table is locked against writers, so
 * a bind that is issuing one either has committed (its credential ends) or waits and issues after the record. The server
 * asks this before it listens; a presentation asks again, for a server whose start could not reach the database.
 */
export async function recordCredentialSwitchOn(db: PrismaClient): Promise<{ ended: number } | null> {
  if (!workerSessionCredentialEnabled()) return null;
  if (switchOnRecorded) return { ended: 0 };
  if (await db.workerSessionCredentialSwitchOn.findUnique({ where: { id: SWITCH_ON_ID }, select: { id: true } })) {
    switchOnRecorded = true;
    return { ended: 0 };
  }
  const result = await runSwitchOnTransaction(db);
  switchOnRecorded = true;
  return result;
}

/**
 * The record only ever goes from absent to present (the row is written once and kept), so once this process has seen it, a
 * presentation need not read it again (#7702 item 3). Only a recording that committed, or a row found, is remembered; a fault
 * leaves it unset. Per process, never per platform: a second replica reads the row once itself.
 *
 * A row removed afterwards (an operator's reset; nothing in the database refuses it) is deliberately not noticed: this process
 * neither records the switch-on again nor ends anything until it restarts. Restart every process after a reset.
 */
let switchOnRecorded = false;

/** Forget that the switch-on was seen, so the next call reads the row again. For tests that empty the table. */
export function resetCredentialSwitchOnMemo(): void {
  switchOnRecorded = false;
}

/**
 * The transaction that waits for the table lock. It gives up in two ways, and either is the retryable AUTH_STORE_BUSY like
 * a busy store, never a server error and never a refused credential (#7702 item 5). Sending it again is safe because it is
 * idempotent: the row is written once (`skipDuplicates`), and only the call that wrote it ends anything.
 *  - Postgres's 55P03, from the transaction's `lock_timeout`: the lock was not free in time (#8088). Prisma's timeout does
 *    not interrupt a statement already waiting, so without it the answer came only when the holder let go. It is 4 s, BELOW
 *    Prisma's 5 s transaction timeout, so that the cancel arrives first and as itself.
 *  - Prisma's P2028: it could not start (no connection within `maxWait`), or it outlasted its timeout.
 * Both share the reason `POOL_WAIT`; a separate one would change the answer's body. Any other fault keeps its own error.
 */
async function runSwitchOnTransaction(db: PrismaClient): Promise<{ ended: number }> {
  try {
    return await switchOnTransaction(db);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError
      && (error.code === 'P2028' || (error.code === 'P2010' && error.meta?.code === '55P03'))) throw new AuthStoreBusyError(error, 'POOL_WAIT');
    throw error;
  }
}

async function switchOnTransaction(db: PrismaClient): Promise<{ ended: number }> {
  return db.$transaction(async (tx) => {
    // #7701 item 9: EXCLUSIVE, not SHARE ROW EXCLUSIVE. SHARE ROW EXCLUSIVE does not conflict with the ROW SHARE a
    // `SELECT … FOR UPDATE` takes, so a door holding a credential row FOR UPDATE could get in first and then wait on this
    // transaction's update of that row while this one waits on it. EXCLUSIVE conflicts with ROW SHARE (and admits only
    // plain reads), so such a door waits here instead.
    await tx.$executeRaw`SET LOCAL lock_timeout = '4s'`;
    await tx.$executeRaw`LOCK TABLE worker_session_credentials IN EXCLUSIVE MODE`;
    const at = new Date();
    const { count: first } = await tx.workerSessionCredentialSwitchOn.createMany({ data: [{ id: SWITCH_ON_ID, firstOnAt: at }], skipDuplicates: true });
    if (first === 0) return { ended: 0 };
    const reason: WorkerSessionCredentialEnd = 'issued-before-switch-on';
    const { count: ended } = await tx.workerSessionCredential.updateMany({ where: { revokedAt: null }, data: { revokedAt: at, revokedReason: reason } });
    return { ended };
  }, { isolationLevel: 'ReadCommitted' });
}

/**
 * `auth`'s slot `checkWorkerSessionCredential` (`auth/needs.ts`, #1880 S3): may this request authenticate with this
 * credential? Not while the switch is off, not before the switch-on is recorded, not when {@link checkWorkerSessionCredential}
 * finds it ended, and not while its session is dormant (hrn:node:hadronmemory.com:specs:cor:agt:020:13): no agent act
 * brings a dormant session back. Dormancy is refused and NOT stamped, because it does not end the session.
 */
export async function acceptWorkerSessionCredential(db: PrismaClient, raw: string): Promise<WorkerSessionCredentialAnswer> {
  if (!workerSessionCredentialEnabled()) return { live: false, reason: 'not-accepted-here' };
  await recordCredentialSwitchOn(db);
  const now = new Date();
  const check = await checkWorkerSessionCredential(db, raw, now);
  if (!check.live) return check;
  const session = await db.session.findUnique({
    where: { id: check.credential.sessionId },
    select: { startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, app: { select: { organizationId: true, sessionDormancyDays: true } } },
  });
  if (!session?.app) return { live: false, reason: 'session-deleted' };
  const lastEvent = (await loadLastEventBySession(db, [check.credential.sessionId])).get(check.credential.sessionId);
  if (isSessionDormant(session, lastEvent, session.app.sessionDormancyDays ?? DEFAULT_SESSION_DORMANCY_DAYS, now)) return { live: false, reason: 'session-dormant' };
  return { live: true, credential: { ...check.credential, organizationId: session.app.organizationId } };
}

/**
 * `auth`'s slot `workerSessionCredentialLiveInTx` (`auth/needs.ts`, #7701 item 2): the credential the token step accepted,
 * judged again inside an authorized transaction, after the caller's anchors are held (`liveTxContext`). Every end the token
 * step judges is judged here ({@link findEndReason}), plus a stamp and the switch, so a credential that ended while the
 * request waited on a lock commits nothing. Writes nothing: a stamp here would roll back with the refusal, and the next
 * presentation stamps it. Dormancy is not judged: it does not end the session, and the token step has just found the session
 * awake.
 *
 * With `lock`, every row an end is decided by is locked before it is judged (`FOR SHARE`; the worker `FOR NO KEY UPDATE`), not only the credential's: most ends
 * do not stamp the credential when they happen (a hold change writes the worker, a withdrawn key or sign-in writes its own
 * row), so a lock on the credential alone would order nothing against them. An end that writes one of these rows either
 * commits first (and is judged here, or a SERIALIZABLE snapshot that predates it fails the locking read and retries) or waits
 * for this transaction. The order is the one a revoker writes in, the cause before the credential (an ended sign-in, then a
 * key, then the worker, then the session, whose end the trigger stamps on the credential; `stampMayNotHold` takes the
 * credential last), so the two cannot wait on each other. A person's deletion deletes their sessions in its own transaction,
 * so the session's lock orders it. The ends that write none of these rows (the holder's loss of the App, an uninstall) stamp
 * the credential in their own transaction (`stampMayNotHold`), so the credential's lock orders them. The credential's ids are
 * immutable (`worker_session_credential_immutable`), and so is a key's `originSignInId` (`user_api_keys_sign_in_root`,
 * `prisma/signin-invariants.sql`), so the unlocked reads that find them are safe.
 */
export async function workerSessionCredentialLiveInTx(tx: Prisma.TransactionClient, credentialId: string, lock: boolean): Promise<boolean> {
  // Why it is refused here is logged as the token step logs it (#7701 item 10; blind P3 at 98212232): a closed word, never
  // the credential. The caller's answer is the same for every reason.
  const refused = (reason: string) => { console.info('worker-session-credential.refused-in-tx', { reason }); return false; };
  if (!workerSessionCredentialEnabled()) return refused('switch-off');
  const row = await tx.workerSessionCredential.findUnique({ where: { id: credentialId } });
  if (!row) return refused('unknown');
  if (row.revokedAt) return refused(row.revokedReason ?? 'revoked');
  if (lock) {
    // amalit-server#8996: the permission a launch credential descends from, first: a withdrawal takes it before the rows below.
    if (row.lineageLaunchConsentId && !(await hostLaunchConsentLive(tx, row.lineageLaunchConsentId, true))) return refused('lineage-withdrawn');
    const originSignInId = row.lineageUserApiKeyId
      ? (await tx.userApiKey.findUnique({ where: { id: row.lineageUserApiKeyId }, select: { originSignInId: true } }))?.originSignInId ?? null
      : null;
    const signIns = [originSignInId, row.lineageSignInId].filter((id): id is string => id !== null).sort();
    if (signIns.length > 0) await tx.$queryRaw`SELECT id FROM sign_ins WHERE id = ANY(${signIns}) ORDER BY id FOR SHARE`;
    if (row.lineageUserApiKeyId) await tx.$queryRaw`SELECT id FROM user_api_keys WHERE id = ${row.lineageUserApiKeyId} FOR SHARE`;
    // The worker row is taken FOR NO KEY UPDATE, not FOR SHARE (blind delta P3-3 at 56e69703): a door that goes on to lock
    // its worker FOR UPDATE (the lapsed-session resume, `resumeOwnLapsedSessionInTx`) would otherwise upgrade a share lock
    // that a second request of the same credential also holds, and the two deadlock. Credential writes of one worker queue
    // here instead; a foreign key to the worker (KEY SHARE) does not wait.
    await tx.$queryRaw`SELECT id FROM workers WHERE id = ${row.workerId} FOR NO KEY UPDATE`;
    await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${row.sessionId} FOR SHARE`;
  }
  const held = lock
    ? await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM worker_session_credentials WHERE id = ${credentialId} AND revoked_at IS NULL FOR SHARE`
    : await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM worker_session_credentials WHERE id = ${credentialId} AND revoked_at IS NULL`;
  if (held.length !== 1) return refused('revoked');
  const ended = await findEndReason(tx, row, new Date());
  return ended === null ? true : refused(ended);
}

type CredentialRow = {
  sessionId: string; workerId: string; appId: string; holderUserId: string; holdAt: Date | null;
  lineageUserApiKeyId: string | null; lineageSignInId: string | null; lineageLaunchConsentId: string | null;
};

/**
 * The first end condition that holds now (QMH), or null while the credential is live. Reads only; stamps nothing.
 * `withoutLineage` leaves out what the credential descends from, for a rotation that gives the new one a lineage of its own.
 */
/** What {@link findEndReason} saw of the holder's row, for a caller that needs it without reading the row again (#9623). */
interface HolderSeen { registrySuspendedAt?: Date | null; localSuspendedAt?: Date | null }

async function findEndReason(
  db: Db, row: CredentialRow, now: Date, withoutLineage = false, holderSeen?: HolderSeen,
): Promise<WorkerSessionCredentialEnd | null> {
  const session = await db.session.findUnique({
    where: { id: row.sessionId },
    select: { endedAt: true, deletedAt: true, expiresAt: true, workerId: true, userId: true, appId: true },
  });
  if (!session || session.deletedAt) return 'session-deleted';
  if (session.endedAt) return 'session-ended';
  if (session.expiresAt && session.expiresAt <= now) return 'session-expired';
  if (session.workerId !== row.workerId || session.userId !== row.holderUserId || session.appId !== row.appId) return 'session-rebound';

  const worker = await db.worker.findUnique({
    where: { id: row.workerId },
    select: { appId: true, retiredAt: true, heldByUserId: true, heldAt: true },
  });
  if (!worker || worker.retiredAt || worker.appId !== row.appId) return 'worker-retired';
  // The hold it was issued under, not merely the same person: a release and a re-take is a new hold (FIT condition 2).
  if (worker.heldByUserId !== row.holderUserId || (worker.heldAt?.getTime() ?? null) !== (row.holdAt?.getTime() ?? null)) return 'hold-changed';

  const holder = await db.user.findUnique({ where: { id: row.holderUserId }, select: { deletedAt: true, roles: true, registrySuspendedAt: true, localSuspendedAt: true } });
  if (!holder || holder.deletedAt) return 'holder-deleted';
  // #9623: a suspension ends nothing (the credential works again on the lift); the token step refuses it, from this read.
  if (holderSeen) { holderSeen.registrySuspendedAt = holder.registrySuspendedAt; holderSeen.localSuspendedAt = holder.localSuspendedAt; }

  const app = await db.app.findUnique({
    where: { id: row.appId },
    select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
  });
  // The holder's platform roles as the user row holds them now, as a launch bind judges them: may they hold it?
  const holderCtx = { db, userId: row.holderUserId, roles: holder.roles } as unknown as Context;
  if (!app || app.deletedAt || app.uninstalledAt || !(await mayHoldWorkerOfApp(holderCtx, app))) return 'holder-may-not-hold';

  // Withdrawn, never expired (QMH): a revoked or deleted login key, a key whose sign-in ended, an ended sign-in. Neither
  // a key's nor a sign-in's expiry is read.
  if (withoutLineage) return null;
  if (row.lineageUserApiKeyId) {
    const key = await db.userApiKey.findUnique({
      where: { id: row.lineageUserApiKeyId },
      select: { userId: true, revokedAt: true, originSignIn: { select: { endedAt: true } } },
    });
    if (!key || key.userId !== row.holderUserId || key.revokedAt || key.originSignIn?.endedAt) return 'lineage-withdrawn';
  }
  if (row.lineageSignInId) {
    const signIn = await db.signIn.findUnique({ where: { id: row.lineageSignInId }, select: { userId: true, endedAt: true } });
    if (!signIn || signIn.userId !== row.holderUserId || signIn.endedAt) return 'lineage-withdrawn';
  }
  // amalit-server#8996: a launch credential lives only while the giving it was redeemed under does. A permission given
  // again is another row, so it never revives this one (FIT delta 3).
  if (row.lineageLaunchConsentId && !(await hostLaunchConsentLive(db, row.lineageLaunchConsentId, false))) return 'lineage-withdrawn';
  return null;
}

/** Why a lost credential is not issued again (#8997): a closed set, answered to the session's own holder only. */
export type CredentialReissueRefusal =
  | Exclude<WorkerSessionCredentialEnd, 'lineage-withdrawn' | 'rotated'>
  | 'session-dormant' | 'host-launched' | 'no-credential'
  /** A relaunch grant's refusals: the session was not launched by this host, or the host's permission is not the live one. */
  | 'not-host-launched' | 'host-permission-withdrawn';

/**
 * #8997 (S6, QMF A: "issued again only if it was lost"): issue a session's credential again, to its holder, by a rotation.
 * The live credential, if there is one, ends as `rotated` and the new one (`reissue`) is issued in the same transaction,
 * so the session never has two live credentials (`worker_session_credentials_live_session_uniq`). Returns the raw value,
 * never stored, for the caller to answer once; or why it is refused.
 *
 * LOST, NOT ENDED (Xan's CHECKED, delta 3). It is issued again when the session's last credential is live (its answer
 * never arrived, or the holder no longer has it), or ended only because the login it descended from was withdrawn: QMH's
 * "needs a new credential from you", which the holder asks with a login that is good. Every other end is for good, and so
 * is refused: the holder lost the App (even if access came back) or it was uninstalled (`holder-may-not-hold`), the worker
 * changed hands, even back to the same person (`hold-changed`), the session ended, expired or was rebound, the worker
 * retired, the first switch-on. A dormant session is refused and not woken (cor:agt:020:13); a session with no credential
 * has nothing to issue again. A host-launched session's is the relaunch grant's to ask for (delta 5, after S5), never the
 * holder's token. An end found here is stamped, so it is final, as a presentation would stamp it.
 *
 * The new credential descends from `lineage`, the login that asked (delta 4), so revoking that login ends it; revoking the
 * first one no longer does. Its hold is the one the old credential was issued under, which the judgment has just found
 * unchanged.
 *
 * The caller holds the bind's authority anchors (the App, its organization and owner, the holder) shared, inside a READ
 * COMMITTED transaction, and has judged the person who asks ({@link mayHoldWorkerOfApp} under `liveTxContext`). Here the
 * rows are taken in the order a revoker writes them: the worker `FOR NO KEY UPDATE` (as a presentation takes it, so two
 * rotations of one worker queue), the session `FOR SHARE` (an end waits; its trigger stamps the credential after), then the
 * credential `FOR UPDATE`.
 *
 * RELAUNCH (delta 1, after S5). With `relaunch`, the rotation is a host's, on a relaunch grant it redeemed: the session must
 * be one this host launched (`not-host-launched` otherwise, and for a credential that no launch issued), and the
 * credential being replaced must descend from `relaunch.consentId`, the holder's live permission for this host, which the
 * caller holds FOR SHARE (`host-permission-withdrawn` otherwise: a permission withdrawn, or given again after, is not this
 * one). The new credential is issued `relaunch` and descends from that permission (delta 4). The other refusals are the
 * same.
 */
export async function reissueWorkerSessionCredential(tx: Prisma.TransactionClient, args: {
  sessionId: string; holderUserId: string; lineage: WorkerSessionCredentialLineage; now?: Date;
  relaunch?: { hostId: string; consentId: string };
}): Promise<{ raw: string } | { refused: CredentialReissueRefusal }> {
  const now = args.now ?? new Date();
  const { relaunch } = args;
  // A relaunch's credential descends from the permission it was redeemed under, and from nothing else (delta 4).
  if (relaunch && (args.lineage.kind !== 'launch-consent' || args.lineage.consentId !== relaunch.consentId)) throw new Error('A relaunch descends from its permission.');
  const session = await tx.session.findUnique({ where: { id: args.sessionId }, select: { workerId: true, appId: true, launchHostId: true } });
  if (!session?.workerId || !session.appId) return { refused: 'no-credential' };
  if (relaunch) {
    if (session.launchHostId !== relaunch.hostId) return { refused: 'not-host-launched' };
  } else if (session.launchHostId) {
    return { refused: 'host-launched' };
  }
  await tx.$queryRaw`SELECT id FROM workers WHERE id = ${session.workerId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${args.sessionId} FOR SHARE`;
  const [last] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM worker_session_credentials WHERE session_id = ${args.sessionId} ORDER BY issued_at DESC, id DESC LIMIT 1 FOR UPDATE`;
  if (!last) return { refused: 'no-credential' };
  const row = await tx.workerSessionCredential.findUniqueOrThrow({ where: { id: last.id } });
  // Its holder only: the caller found the session theirs; a credential issued to someone else is not theirs to replace.
  if (row.holderUserId !== args.holderUserId) return { refused: 'session-rebound' };
  // A credential a host's start issued under a launch permission (S5) is the relaunch grant's to replace, never the login's.
  const launched = row.issuedVia === 'launch' || row.issuedVia === 'relaunch';
  if (!relaunch && launched) return { refused: 'host-launched' };
  if (relaunch && !launched) return { refused: 'not-host-launched' };
  if (relaunch && row.lineageLaunchConsentId !== relaunch.consentId) {
    if (!row.revokedAt && !(await hostLaunchConsentLive(tx, row.lineageLaunchConsentId!, false))) {
      await tx.workerSessionCredential.update({ where: { id: row.id }, data: { revokedAt: now, revokedReason: 'lineage-withdrawn' } });
    }
    return { refused: 'host-permission-withdrawn' };
  }
  if (row.revokedAt && row.revokedReason !== 'lineage-withdrawn') {
    return { refused: row.revokedReason as CredentialReissueRefusal };
  }
  const ended = await findEndReason(tx, row, now, true);
  if (ended) {
    if (!row.revokedAt) await tx.workerSessionCredential.update({ where: { id: row.id }, data: { revokedAt: now, revokedReason: ended } });
    return { refused: ended as CredentialReissueRefusal };
  }
  const dormancy = await tx.session.findUniqueOrThrow({
    where: { id: args.sessionId },
    select: { startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, app: { select: { sessionDormancyDays: true } } },
  });
  const lastEvent = (await loadLastEventBySession(tx, [args.sessionId])).get(args.sessionId);
  if (isSessionDormant(dormancy, lastEvent, dormancy.app?.sessionDormancyDays ?? DEFAULT_SESSION_DORMANCY_DAYS, now)) return { refused: 'session-dormant' };
  if (!row.revokedAt) {
    const reason: WorkerSessionCredentialEnd = 'rotated';
    await tx.workerSessionCredential.update({ where: { id: row.id }, data: { revokedAt: now, revokedReason: reason } });
  }
  const raw = await issueWorkerSessionCredential(tx, {
    sessionId: args.sessionId, workerId: row.workerId, appId: row.appId, holderUserId: row.holderUserId, holdAt: row.holdAt,
    lineage: args.lineage, issuedVia: relaunch ? 'relaunch' : 'reissue',
  });
  return { raw };
}

/**
 * The raw value issued by a bind, kept beside the object the bind answers with and nowhere else: a WeakMap, so it is
 * never a property that a serializer, a log line or another read of the session could carry. Only `Session.credential`
 * reads it, so the value appears on the answer of the bind that issued it and on no other read.
 */
const issued = new WeakMap<object, string>();

export function attachIssuedCredential<T extends object>(answer: T, raw: string | null): T {
  if (raw) issued.set(answer, raw);
  return answer;
}

export function issuedCredentialOf(answer: object): string | null {
  return issued.get(answer) ?? null;
}
