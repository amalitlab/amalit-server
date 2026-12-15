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
 * ACCEPTED NOWHERE YET. Nothing authenticates with it (the credential step is S3), so it changes no caller's rights.
 * {@link checkWorkerSessionCredential} is the liveness check S3 will run on every presentation.
 */
import { createHash, randomBytes } from 'crypto';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { isRunPrincipal } from '../../auth/lib/auth/runPrincipal.js';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from './auth/appParticipantRead.js';
import { managesApp } from './auth/appManagement.js';

export const WORKER_SESSION_CREDENTIAL_PREFIX = 'hdr_wsc_';
const RAW_PATTERN = /^hdr_wsc_[0-9a-f]{64}$/;

type Db = PrismaClient | Prisma.TransactionClient;

/** What the person's own credential on the bind was, so that "withdrawn" can be told apart from "expired" (QMH). */
export type WorkerSessionCredentialLineage =
  | { kind: 'user-api-key'; userApiKeyId: string; signInId: string | null }
  | { kind: 'sign-in'; signInId: string }
  | { kind: 'token' };

/** Why a credential is not live. Closed set, the same as `chk_worker_session_credential_shape`'s. */
export type WorkerSessionCredentialEnd =
  | 'session-ended' | 'session-deleted' | 'session-expired' | 'session-rebound' | 'worker-retired' | 'hold-changed'
  | 'holder-deleted' | 'holder-may-not-hold' | 'lineage-withdrawn';

export type WorkerSessionCredentialCheck =
  | { live: true; credential: { id: string; sessionId: string; workerId: string; appId: string; holderUserId: string } }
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
  ctx: Pick<Context, 'userId' | 'impersonation' | 'appKeyId' | 'clientId' | 'apiKeyId' | 'signInId'>,
): WorkerSessionCredentialLineage | null {
  if (!ctx.userId || ctx.impersonation || ctx.appKeyId || isRunPrincipal(ctx)) return null;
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
      issuedVia: 'bind',
      lineageKind: lineage.kind,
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
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  if (!(await isAppParticipant(ctx, app))) return false;
  return app.ownerUserId === null || ctx.userId === app.ownerUserId || (await managesApp(ctx, app, 'hold-worker'));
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
  const ended = await findEndReason(db, row, now);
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
    credential: { id: row.id, sessionId: row.sessionId, workerId: row.workerId, appId: row.appId, holderUserId: row.holderUserId },
  };
}

type CredentialRow = {
  sessionId: string; workerId: string; appId: string; holderUserId: string; holdAt: Date | null;
  lineageUserApiKeyId: string | null; lineageSignInId: string | null;
};

/** The first end condition that holds now (QMH), or null while the credential is live. Reads only; stamps nothing. */
async function findEndReason(db: Db, row: CredentialRow, now: Date): Promise<WorkerSessionCredentialEnd | null> {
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

  const holder = await db.user.findUnique({ where: { id: row.holderUserId }, select: { deletedAt: true, roles: true } });
  if (!holder || holder.deletedAt) return 'holder-deleted';

  const app = await db.app.findUnique({
    where: { id: row.appId },
    select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
  });
  // The holder's platform roles as the user row holds them now, as a launch bind judges them: may they hold it?
  const holderCtx = { db, userId: row.holderUserId, roles: holder.roles } as unknown as Context;
  if (!app || app.deletedAt || app.uninstalledAt || !(await mayHoldWorkerOfApp(holderCtx, app))) return 'holder-may-not-hold';

  // Withdrawn, never expired (QMH): a revoked or deleted login key, a key whose sign-in ended, an ended sign-in. Neither
  // a key's nor a sign-in's expiry is read.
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
  return null;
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
