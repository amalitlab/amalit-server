/**
 * #1353 — the own-worker session/read machinery that the team wake and mark paths
 * share: the explicit `markOwnTeamChatRead`, the read-cursor advance behind a
 * served team-chat read (`maybeAdvanceOwnChannelRead`), the lapsed-session resume
 * rules (#1617 B), the Channel incarnation fence (#2181), `mayStillDriveWorkerApp`
 * and the wake-proof secret (`workerProofSecret`).
 *
 * The attention POLL this module used to be named for (#4509 renamed it) — the v1 one-shot `teamAttention`,
 * the #1384 paged successor and the switchover — was retired by #2027 S11; its scan
 * engine, signed tokens and continuation codec are gone. What bounds every door here
 * is still the caller's own live Worker session and current App participation. This
 * matters for `maybeAdvanceOwnChannelRead`: without a presented execution session, an
 * ordinary transcript read remains the old read-only act. #3818 deliberately refuses
 * an accepted principal presenting a superseded session.
 */

import { refuseSupersededSession } from './sessionSuperseded.js';
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from './auth/appParticipantRead.js';
import { withAuthorizedTx } from '../../auth/api/graphql/schema/authorizedTx.js';
import type { AuthorityAnchor } from '../../auth/lib/auth/authorityAnchors.js';
import { resolveAppRef } from './entityRef/appRef.js';
import { AppNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { resolveChannelRefId } from './entityRef/channelRef.js';
import { resolveRegister } from './resolveRegister.js';
import { advanceReadState, diagnoseNoStamp, readStateIncarnations, recordCheckMiss, stampChannelCheck } from './channelReadState.js';
import { raiseDeliveryMark, raiseReadIfMentionOnly } from './workerMarks.js';
import { mentionsWorkerOf } from './mentionsReadResolution.js';
import { escapePrismaLikePattern } from '../../core/lib/literalLocPrefix.js';
import {
  isSessionLive,
  isSessionLiveNow,
  loadLastEventBySession,
  sessionActivityAt,
  OPEN_SESSION_SCAN_CAP,
  recentlyTouchedFilter,
  touchLiveSession,
  isSessionDormant,
  DEFAULT_SESSION_DORMANCY_DAYS,
  toNaiveUtc,
} from './sessionActivity.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';

function fail(message: string, code: string, extra: Record<string, unknown> = {}): never {
  throw new GraphQLError(message, { extensions: { code, ...extra } });
}

/**
 * #2181 — the typed refusal for a guarded read or mark whose Channel is no longer the incarnation the caller read.
 * The server never retargets: the caller reads the current incarnation and pages again.
 */
export function channelIncarnationChanged(channelId: string, currentIncarnation: number | null, expected?: number): GraphQLError {
  const pinned = expected != null ? `, you pinned ${expected}` : '';
  return new GraphQLError(
    `Channel ${channelId} was recreated since you read it (it is now incarnation ${currentIncarnation ?? 'unknown'}${pinned}). ` +
      'Read it again and pin the new incarnation; do not repeat this call.',
    { extensions: { code: 'CHANNEL_INCARNATION_CHANGED', channelId, currentIncarnation } },
  );
}

/**
 * #2181 — the deciding fence. Takes the Channel row `FOR SHARE` as the FIRST statement of the caller's transaction and
 * compares its live incarnation with the expected one (after any authorization anchors the caller's transaction
 * already took; no row lock of the read/ack protocols precedes it). Every supported delete / recreate / restore writer ends in an
 * `UPDATE channels` on this row, so it serializes with the guarded effects in both orders; read-state rows are only
 * ever locked after it (channel row, then read-state row). A mismatch throws and the caller's transaction writes nothing.
 */
export async function fenceChannelIncarnation(tx: Prisma.TransactionClient, channelId: string, expected: number): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ incarnation: number; deleted_at: Date | null }>>`
    SELECT incarnation, deleted_at FROM channels WHERE id = ${channelId} FOR SHARE`;
  const row = rows[0];
  if (!row || row.deleted_at) fail('No readable registered Channel matches.', 'CHANNEL_NOT_FOUND');
  if (row.incarnation !== expected) throw channelIncarnationChanged(channelId, row.incarnation, expected);
}

/** The raw secret behind the wake-proof and delivery-batch-proof HMAC keys
 * (`tickers/wakeProof.ts`): each derivation labels its own domain
 * (`hadron-wake-proof-v1`, `hadron-batch-proof-v1`), so the two never share a
 * key. The v2 paged-attention codec that also consumed this secret was retired
 * with the attention API (#2027 S11). */
export function workerProofSecret(): string {
  const secret = process.env[PROOF_SECRET_ENV] || process.env.JWT_SECRET;
  if (!secret) fail('The worker proof signer is not configured.', 'WORKER_PROOF_NOT_CONFIGURED');
  return secret;
}

/** The proof secret's env name (#4509; its pre-#4509 name was dropped in #4989). */
export const PROOF_SECRET_ENV = 'WORKER_PROOF_TOKEN_SECRET';

/**
 * A LIVE App: not deleted, not uninstalled, and — when org-owned — in an org
 * that is not soft-deleted. `softDeleteOrganizationCore` stamps only the org
 * and keeps its membership rows, so the App row and `isAppParticipant` alone
 * would go on admitting a deleted org's former participants (#1362 review).
 */
const LIVE_APP_WHERE: Prisma.AppWhereInput = {
  deletedAt: null,
  uninstalledAt: null,
  OR: [{ organizationId: null }, { organization: { deletedAt: null } }],
};

/**
 * May this caller STILL drive a worker of `appId` (#1540, Codex-worker P1 on
 * #1542)? A session's `userId` is historical — stamped at bind, never revoked —
 * so keeping a session alive needs CURRENT eligibility, the rule
 * `ownLiveSessionWorker` and the MCP heartbeat already apply: a user must still
 * participate in the worker's live App (its org not deleted); a pure App-key
 * caller only for its own App. Impersonation never drives anything.
 */
export async function mayStillDriveWorkerApp(ctx: ContextBase, appId: string): Promise<boolean> {
  if (ctx.impersonation) return false;
  if (!ctx.userId) return !!ctx.appId && ctx.appId === appId;
  const app = await ctx.db.app.findFirst({
    where: { id: appId, ...LIVE_APP_WHERE },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  return !!app && (await isAppParticipant(ctx, app));
}

/**
 * The App gate the own-worker acts (the explicit mark-read, and before #2027 S11
 * the attention poll) share: an ordinary non-impersonated user, a live App, and
 * current participation. Existing-but-unreadable and absent Apps answer alike.
 */
async function resolvePilotApp(ctx: Context, appRef: string): Promise<{ id: string }> {
  if (!ctx.userId || ctx.impersonation) fail('This operation is available only to an ordinary user.', 'FORBIDDEN');
  let id: string;
  try {
    ({ id } = await resolveAppRef(ctx.db, appRef));
  } catch (error) {
    if (error instanceof AppNotFoundError) fail('App not found.', 'APP_NOT_FOUND');
    throw error;
  }
  const app = await ctx.db.app.findFirst({
    where: { id, ...LIVE_APP_WHERE },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  // Existing-but-unreadable and absent Apps are indistinguishable.
  if (!app || !(await isAppParticipant(ctx, app))) fail('App not found.', 'APP_NOT_FOUND');
  return app;
}

/** The deciding columns a resume re-reads; one shape for the pre-check and the locked pass. */
const RESUME_SESSION_SELECT = {
  id: true, userId: true, appId: true, workerId: true, endedAt: true, deletedAt: true, expiresAt: true,
  type: true, startedAt: true, updatedAt: true, autoExpiredAt: true,
  worker: { select: { appId: true, heldByUserId: true, retiredAt: true, app: { select: { sessionDormancyDays: true } } } },
} as const;

/** What a lapsed-session resume would do: resume, refuse as DORMANT (DY-5), or refuse. */
export type ResumeVerdict = 'OK' | 'DORMANT' | 'REFUSED';

/**
 * #5000: WHY a resume was refused, as a code a client can print. It names the condition and never another worker or
 * session (cor:agt:020:09). A caller who does not own the session (or names none) always gets NOT_OWNER, so the code is
 * no existence oracle: ENDED, OTHER_SESSION_LIVE, LIVENESS_UNKNOWN and DORMANT are told only to the session's own
 * holder. LIVENESS_UNKNOWN (#5121) means the scan overflowed and found no live row: it claims nothing about the rest
 * (hrn:node:hadronmemory.com:specs:cor:agt:020:11, unknown is its own answer), and carries no count and no id.
 */
export type ResumeRefusalReason = 'NOT_OWNER' | 'ENDED' | 'OTHER_SESSION_LIVE' | 'LIVENESS_UNKNOWN' | 'DORMANT';
export type ResumeDecision = { verdict: 'OK' } | { verdict: 'DORMANT' | 'REFUSED'; reason: ResumeRefusalReason };

/** The principals that may resume at all: an ordinary user, or a pure App key (DY-1). */
function resumingPrincipal(ctx: ContextBase): 'user' | 'appKey' | null {
  if (ctx.impersonation) return null;
  if (ctx.userId) return 'user';
  if (ctx.appId) return 'appKey';
  return null;
}

/**
 * Lapsed-session resume (rulings DA, DI, DY-1, DY-5), evaluated against one
 * database view (`db` is the client or the caller's transaction) for a
 * session that is NOT live:
 *
 *  (i)   open, not deleted, not past a hard `expiresAt` (a promise made at
 *        start is never extended);
 *  (ii)  the session is the caller's OWN, by the `bindSession` rule: a user's
 *        own session (no admin or impersonation resume), or, for a pure App
 *        key (DY-1), a person-less session of that key's App on a worker of
 *        that App. The caller must still be able to drive the worker's App NOW;
 *  (iii) the name: a user must HOLD it (cor:agt:020:09); an App key resumes
 *        only an UNHELD worker, since a held name is a person's;
 *  (iv)  no other session on that worker is live. A scan that hits the cap
 *        refuses rather than decide on a truncated set (#1625 review, P3), as
 *        OTHER_SESSION_LIVE only if a scanned row is live, else
 *        LIVENESS_UNKNOWN (#5121);
 *  (v)   DY-5: the session is not DORMANT, meaning idle for less than its
 *        App's `sessionDormancyDays`. Past that, no agent act resumes it;
 *        only its human holder's explicit rebind brings the worker back.
 */
async function resumeVerdict(ctx: ContextBase, db: DbClient, sessionId: string, now: Date): Promise<ResumeVerdict> {
  return (await resumeDecision(ctx, db, sessionId, now)).verdict;
}

/**
 * {@link resumeVerdict} with the failed condition named (#5000). Ownership is judged FIRST, so a refusal that is not the
 * caller's own session is NOT_OWNER whatever state that session is in; the state-revealing reasons follow only for the owner.
 */
async function resumeDecision(ctx: ContextBase, db: DbClient, sessionId: string, now: Date): Promise<ResumeDecision> {
  const notOwner: ResumeDecision = { verdict: 'REFUSED', reason: 'NOT_OWNER' };
  // #1880 (S3): a worker session's credential resumes its own session only, never another of its holder's.
  if (ctx.workerCredential && ctx.workerCredential.sessionId !== sessionId) return notOwner;
  const principal = resumingPrincipal(ctx);
  if (!principal) return notOwner;
  const s = await db.session.findUnique({ where: { id: sessionId }, select: RESUME_SESSION_SELECT });
  if (!s || !s.worker) return notOwner;
  const owns = principal === 'user'
    ? s.userId === ctx.userId && s.worker.heldByUserId === ctx.userId
    : s.userId === null && s.appId === ctx.appId && s.worker.appId === ctx.appId && s.worker.heldByUserId === null;
  if (!owns) return notOwner;
  if (
    s.endedAt || s.deletedAt || !s.workerId ||
    (s.expiresAt && s.expiresAt.getTime() <= now.getTime()) ||
    s.worker.retiredAt
  ) return { verdict: 'REFUSED', reason: 'ENDED' };
  if (!(await mayStillDriveWorkerApp({ ...ctx, db } as Context, s.worker.appId))) return notOwner;
  const ownEvent = (await loadLastEventBySession(db as never, [s.id])).get(s.id);
  if (isSessionDormant(s, ownEvent, s.worker.app?.sessionDormancyDays ?? DEFAULT_SESSION_DORMANCY_DAYS, now)) return { verdict: 'DORMANT', reason: 'DORMANT' };
  const others = await db.session.findMany({
    where: {
      workerId: s.workerId, id: { not: sessionId }, endedAt: null, deletedAt: null,
      ...recentlyTouchedFilter(now),
    },
    orderBy: [{ updatedAt: { sort: 'desc', nulls: 'last' } }, { startedAt: 'desc' }],
    select: { id: true, type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true },
    take: OPEN_SESSION_SCAN_CAP + 1,
  });
  const events = await loadLastEventBySession(db as never, others.map((o) => o.id));
  if (others.some((o) => isSessionLive(o, events.get(o.id), now))) return { verdict: 'REFUSED', reason: 'OTHER_SESSION_LIVE' };
  // A truncated set never resumes; with nothing live among the rows read, the rest is unknown, not live (#5121).
  return others.length > OPEN_SESSION_SCAN_CAP ? { verdict: 'REFUSED', reason: 'LIVENESS_UNKNOWN' } : { verdict: 'OK' };
}

/** #5000: the lock-free verdict with its refusal reason, for a gate that must say why. */
export async function lapsedResumeDecision(ctx: ContextBase, sessionId: string): Promise<ResumeDecision> {
  return resumeDecision(ctx, ctx.db, sessionId, new Date());
}

/**
 * Lock-free: what WOULD this caller's next act do to this lapsed session?
 * Lets a gate refuse early (and say DORMANT when it is), and lets routing
 * decide. It writes nothing and guarantees nothing: the act itself resumes
 * through {@link resumeOwnLapsedSessionInTx}, which re-decides under the lock.
 */
export async function lapsedResumeVerdict(ctx: ContextBase, sessionId: string): Promise<ResumeVerdict> {
  return resumeVerdict(ctx, ctx.db, sessionId, new Date());
}

/**
 * #1617 B: a lock-free answer to "WOULD this caller's next act resume this
 * lapsed session?". It lets a gate refuse early with SESSION_NOT_LIVE, and lets
 * monitor routing include the worker. It writes nothing and guarantees
 * nothing: the act itself must resume through {@link resumeOwnLapsedSessionInTx},
 * which re-decides under the lock.
 */
export async function mayResumeOwnLapsedSession(ctx: ContextBase, sessionId: string): Promise<boolean> {
  return (await lapsedResumeVerdict(ctx, sessionId)) === 'OK';
}

/**
 * #1617 B: resume a lapsed session INSIDE the transaction of the act that
 * resumes it (#1625 review, Baloo P2-1), so an act refused anywhere later in
 * that transaction rolls the resume back with it. A post resumes in its append
 * transaction and a mark-read in its cursor write, never ahead of them.
 *
 * Fenced by the lifecycle locks a bind takes, in the same order (Baloo P2-2,
 * P2-3): the App `FOR SHARE` (an uninstall or delete waits, or is seen), then
 * the Worker `FOR UPDATE`, which every worker bind also takes, so a bind and a
 * resume of the same worker serialize. Every condition is re-read AFTER the
 * locks, and the write is guarded on the same columns, including the hard
 * expiry, so nothing decided before the lock wait is trusted.
 *
 * Returns false when a condition refuses. A database error propagates: it is
 * a failure of the act, not a business refusal (#1625 review, local P3).
 */
export async function resumeOwnLapsedSessionInTx(
  ctx: Context,
  tx: Prisma.TransactionClient,
  sessionId: string,
): Promise<boolean> {
  return (await tryResumeOwnLapsedSessionInTx(ctx, tx, sessionId)) === null;
}

/** {@link resumeOwnLapsedSessionInTx} that names the refusing condition (#5000): null when it resumed. */
export async function tryResumeOwnLapsedSessionInTx(
  ctx: ContextBase,
  tx: Prisma.TransactionClient,
  sessionId: string,
): Promise<ResumeRefusalReason | null> {
  return (await resumeOwnSessionFromHostInTx(ctx, tx, sessionId)).reason;
}

/**
 * #8433 (hrn:node:hadronmemory.com:specs:cor:agt:020:03, Proposed clause; QABL, allow): the host a `resumeSession` came
 * from, and whether the caller takes the session over. Only `resumeSession` on an OPEN session passes one; every other
 * resume (a post, a read, a mark-read) names no host and is judged exactly as before.
 */
export interface ResumeDriver {
  /** The caller's self-reported host (`ResumeSessionInput.host`); blank or null means none was sent. */
  host: string | null | undefined;
  /** The informed takeover (#940's contract): the caller was shown who drives the session and proceeds anyway. */
  force: boolean;
  /**
   * #8673: the driver the caller was shown (`ResumeSessionInput.expectedDrivenFrom`), compared trimmed. Null or omitted
   * means none was named, and nothing is compared. Judged on the resume of an OPEN session only; a rotation (the claimed
   * session ended) starts a new one through startSession and never reaches this gate. When no driver is recorded the
   * refusal names none (`drivenFrom` null) and tells the caller to leave this out: deliberate, since there is nothing to
   * name, and the retry then drops the compare.
   */
  expectedDrivenFrom?: string | null;
}

/**
 * The session is LIVE and was last driven from another host (#8433), or its driver is not the one the caller named
 * (#8673, `changed`). `drivenFrom` is the compared value (`lastDrivenFromHost`, else `host`; null when neither records
 * one), and `lastSeenAt` the session's own derived activity: both are about the caller's OWN session, which this gate
 * admits only after ownership, so nothing here is about anyone else's.
 */
export interface DrivenElsewhere {
  drivenFrom: string | null;
  lastSeenAt: Date;
  changed: boolean;
}

/** What the refusal shows for a stored host made only of control characters, which would otherwise show as nothing. */
export const HOST_CONTROL_ONLY = '(control characters only)';

/**
 * #8738: a stored host as the refusal shows it. The host is self-reported and bounded only for NUL and unpaired surrogates
 * (`refuseUnstorableHost`), so ESC, CR/LF and the like are storable and would reach the holder's terminal or log: every C0
 * and C1 control character (DEL included) and U+2028/U+2029 is replaced by a space, then the result is trimmed; a host
 * that is nothing but such characters shows as `HOST_CONTROL_ONLY`, never as an empty string. Output only: the stored value
 * and the stored-value comparison are untouched. One amendment, recorded on #8738: `expectedDrivenFrom` also names the
 * driver when it equals this form (the shown value must be sendable back, #8673); two stored hosts that clean to the same
 * text therefore both match it, which is no wider than the guard itself (it judges the caller's own session only).
 */
export function hostAsShown(host: string): string {
  return host.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim() || HOST_CONTROL_ONLY;
}

/** What a resume answered: it resumed (both null), was refused for a named condition, or was held out as driven elsewhere. */
export interface ResumeOutcome {
  reason: ResumeRefusalReason | null;
  drivenElsewhere: DrivenElsewhere | null;
}

/**
 * {@link tryResumeOwnLapsedSessionInTx} plus the cross-host guard of #8433. Under the same App `FOR SHARE` and Worker
 * `FOR UPDATE` locks, after {@link resumeDecision} permits the resume and before the touch write:
 *
 * - If the caller sent a host and the session records another one (`lastDrivenFromHost`, falling back to `host`), and
 *   the session is LIVE (the one derived predicate WORKER_TAKEN and every post gate use, {@link isSessionLive}, judged
 *   at the DATABASE clock, not the app's), the resume is held out (`drivenElsewhere`) unless `force`. Nothing is written.
 * - #8673: if the caller named the driver it was shown and the recorded one differs, the resume is held out the same way,
 *   with or without `force`, live or idle, and whether or not the caller sent a host of its own. No recorded driver
 *   differs from every name (fails closed). The one exception: the recorded driver is the caller's own host, so nobody is
 *   displaced (a repeated takeover whose answer was lost).
 * - Otherwise it passes and records the caller's host in `lastDrivenFromHost`; a takeover also touches `updatedBy`.
 *   `Session.host` and `transcriptPath` are never overwritten: the session carries the machine it ran on and where its
 *   transcript lives (cor:dmo:070:05).
 *
 * Same host, no recorded host, no host sent and a session idle past its window all pass. Every binding and resume of
 * one worker serializes on the Worker lock, so the host read here is the one the write follows: two concurrent resumes
 * from two hosts cannot both pass. The host is self-reported: this is a guard against honest duplicates, not a security
 * boundary, and not fencing (that is the per-session credential).
 */
export async function resumeOwnSessionFromHostInTx(
  ctx: ContextBase,
  tx: Prisma.TransactionClient,
  sessionId: string,
  driver?: ResumeDriver,
): Promise<ResumeOutcome> {
  const refused = (reason: ResumeRefusalReason): ResumeOutcome => ({ reason, drivenElsewhere: null });
  const principal = resumingPrincipal(ctx);
  if (!principal) return refused('NOT_OWNER');
  const pre = await tx.session.findUnique({
    where: { id: sessionId },
    select: { userId: true, appId: true, workerId: true, worker: { select: { appId: true } } },
  });
  if (!pre?.workerId || !pre.worker) return refused('NOT_OWNER');
  // Refuse foreign refs before taking another tenant's lifecycle locks
  // (#1741, Rook P3). This is only an early rejection: resumeVerdict and the
  // guarded update still re-check ownership after the App/Worker lock wait.
  if (principal === 'user' ? pre.userId !== ctx.userId
    : pre.userId !== null || pre.appId !== ctx.appId || pre.worker.appId !== ctx.appId) return refused('NOT_OWNER');
  const [app] = await tx.$queryRaw<Array<{ deleted_at: Date | null; uninstalled_at: Date | null }>>`
    SELECT deleted_at, uninstalled_at FROM apps WHERE id = ${pre.worker.appId} FOR SHARE`;
  if (!app || app.deleted_at || app.uninstalled_at) return refused('NOT_OWNER');
  await tx.$queryRaw`SELECT id FROM workers WHERE id = ${pre.workerId} FOR UPDATE`;
  const now = new Date();
  // #8740: the database clock, read at most once in this transaction. The guard judges liveness on it, so the touch below
  // writes it: an app clock behind the database would otherwise stamp an older `updatedAt` than the guard's own reading of
  // "now", and the next cross-host resume would read the session as idle sooner and admit it without `force`. This write only:
  // every other `updatedAt` (Prisma's `@updatedAt`) keeps the app clock.
  let dbClock: Date | null = null;
  const databaseNow = async (): Promise<Date> => {
    if (!dbClock) [{ now: dbClock }] = await tx.$queryRaw<{ now: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS now`;
    return dbClock!;
  };
  const db = tx as unknown as Context['db'];
  const decision = await resumeDecision(ctx, db, sessionId, now);
  if (decision.verdict !== 'OK') return refused(decision.reason);

  // #8433: the cross-host guard, after ownership and every lifecycle condition (so it tells only the session's own
  // holder anything), under the Worker lock, before any write.
  const callerHost = driver?.host?.trim() || null;
  let hostWrite: { lastDrivenFromHost: string; updatedBy?: string } | null = null;
  const expectedHost = driver?.expectedDrivenFrom?.trim() ?? null;
  if (driver && (callerHost || expectedHost !== null)) {
    const stored = await tx.session.findUniqueOrThrow({
      where: { id: sessionId },
      select: {
        host: true, lastDrivenFromHost: true,
        type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true,
      },
    });
    const drivenFrom = (stored.lastDrivenFromHost ?? stored.host)?.trim() || null;
    const takeover = callerHost !== null && drivenFrom !== null && drivenFrom !== callerHost;
    const namesDriver = expectedHost !== null && drivenFrom !== null && (drivenFrom === expectedHost || hostAsShown(drivenFrom) === expectedHost);
    const changed = expectedHost !== null && !namesDriver && (drivenFrom === null || drivenFrom !== callerHost);
    if (changed || (takeover && !driver.force)) {
      const dbNow = await databaseNow();
      const lastEventAt = (await loadLastEventBySession(db as never, [sessionId])).get(sessionId);
      if (changed || isSessionLive(stored, lastEventAt, dbNow)) {
        return { reason: null, drivenElsewhere: { drivenFrom, lastSeenAt: sessionActivityAt(stored, lastEventAt), changed } };
      }
    }
    if (callerHost && stored.lastDrivenFromHost !== callerHost) {
      hostWrite = { lastDrivenFromHost: callerHost, ...(takeover && ctx.userId ? { updatedBy: ctx.userId } : {}) };
    }
  }

  const touched = await tx.session.updateMany({
    where: {
      id: sessionId, workerId: pre.workerId, endedAt: null, deletedAt: null,
      // The same ownership the verdict checked, re-guarded on the write.
      ...(ctx.userId ? { userId: ctx.userId } : { userId: null, appId: ctx.appId }),
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    data: { updatedAt: await databaseNow(), ...(hostWrite ?? {}) },
  });
  // A guarded write that matched nothing means the session ended or expired between the decision and the write.
  return touched.count === 1 ? { reason: null, drivenElsewhere: null } : refused('ENDED');
}

/** #1617 B: resume in a transaction of its own, for an act (a served read) that has no write to join. */
export async function reviveOwnLapsedSession(ctx: Context, sessionId: string): Promise<boolean> {
  return ctx.db.$transaction((tx) => resumeOwnLapsedSessionInTx(ctx, tx, sessionId));
}

/**
 * #1617 B: the Workers this user could RESUME in this App, meaning a lapsed own
 * session that {@link reviveOwnLapsedSession} would revive on the worker's next
 * attributed act. Monitor-mode routing includes them, so a worker left quiet
 * past its idle window is still woken by a mention. Observing never revives
 * anything: the worker's own read or post does that.
 *
 * Mirrors the revival conditions without the lock; a race that changes the
 * answer costs at most one nudge the worker's own act then refuses.
 */
export async function resumableOwnWorkerIds(
  ctx: Context,
  args: { userId: string; appId: string; workerId?: string; now: Date },
): Promise<Set<string>> {
  const db = ctx.db;
  // (ii)'s eligibility leg (#1625 review, local P3): every candidate is a
  // worker of `appId`, so one participation check covers them all. A driver
  // who lost the App is not routed, just as their act would not resume.
  if (!(await mayStillDriveWorkerApp(ctx, args.appId))) return new Set();
  const rows = await db.session.findMany({
    where: {
      userId: args.userId,
      workerId: args.workerId ?? { not: null },
      endedAt: null,
      deletedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: args.now } }],
      worker: { appId: args.appId, retiredAt: null, heldByUserId: args.userId },
    },
    orderBy: [{ updatedAt: { sort: 'desc' as const, nulls: 'last' as const } }, { startedAt: 'desc' as const }],
    select: {
      id: true, workerId: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true,
      worker: { select: { app: { select: { sessionDormancyDays: true } } } },
    },
    take: OPEN_SESSION_SCAN_CAP,
  });
  // DY-5: a DORMANT session is past what any agent act may resume, so it does
  // not keep its worker routed either. Only a rebind brings that worker back.
  const ownEvents = await loadLastEventBySession(db as never, rows.map((r) => r.id));
  const candidates = [...new Set(
    rows
      .filter((r) => !isSessionDormant(
        r, ownEvents.get(r.id), r.worker?.app?.sessionDormancyDays ?? DEFAULT_SESSION_DORMANCY_DAYS, args.now,
      ))
      .map((r) => r.workerId!)
      .filter(Boolean),
  )];
  if (candidates.length === 0) return new Set();
  // (iv): a worker with ANY live session is not resumed. If that session is
  // the caller's own, the worker is already a live target.
  const live = await db.session.findMany({
    where: {
      workerId: { in: candidates }, endedAt: null, deletedAt: null,
      ...recentlyTouchedFilter(args.now),
    },
    select: { id: true, workerId: true, type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true },
    take: OPEN_SESSION_SCAN_CAP,
  });
  const events = await loadLastEventBySession(db as never, live.map((l) => l.id));
  const busy = new Set(live.filter((l) => isSessionLive(l, events.get(l.id), args.now)).map((l) => l.workerId!));
  return new Set(candidates.filter((w) => !busy.has(w)));
}

/**
 * Resolve one exact, live, caller-owned Worker session and its owning App. `readOnly` is the re-check under a lock
 * that holds the session row FOR SHARE (#2101, George P2): no heartbeat, since another reader may hold the same row
 * shared while waiting on a lock this caller holds. Resuming a lapsed session is the caller's write, never done here.
 */
async function ownLiveSessionWorker(
  ctx: ContextBase,
  sessionRef: string,
  expectedAppId?: string,
  opts: { readOnly?: boolean } = {},
): Promise<{ workerId: string; appId: string; sessionId: string; lapsed: boolean } | null> {
  // #1880 (S3): a worker session's credential is that one worker, so no other of its holder's sessions answers here.
  if (ctx.workerCredential && ctx.workerCredential.sessionId !== sessionRef.trim()) return null;
  await refuseSupersededSession(ctx, sessionRef.trim());
  if (!ctx.userId || ctx.impersonation) return null;
  const session = await ctx.db.session.findFirst({
    where: {
      id: sessionRef.trim(),
      userId: ctx.userId,
      appId: expectedAppId,
      workerId: { not: null },
      endedAt: null,
      deletedAt: null,
      worker: { retiredAt: null },
    },
    select: {
      id: true,
      appId: true,
      workerId: true,
      type: true,
      startedAt: true,
      updatedAt: true,
      autoExpiredAt: true,
      endedAt: true,
      expiresAt: true,
      worker: { select: { appId: true } },
    },
  });
  if (
    !session?.workerId ||
    !session.appId ||
    session.worker?.appId !== session.appId
  ) return null;
  // A historical Session.userId proves who started the Worker, not who may
  // still drive it. Recheck current App participation before a read mutates
  // its cursor, including when the Channel is independently readable.
  const app = await ctx.db.app.findFirst({
    where: { id: session.appId, ...LIVE_APP_WHERE },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  if (!app || !(await isAppParticipant(ctx, app))) return null;
  // #7318: the last usage event is read only when the row alone does not prove the session live (same verdict).
  if (await isSessionLiveNow(ctx.db as never, session, new Date())) {
    // #1540 — a read or mark-read through the session is its driver driving it.
    // Owned, eligible and live are all established above, so keep it alive.
    if (!opts.readOnly) await touchLiveSession(ctx.db, session.id);
    return { workerId: session.workerId, appId: session.appId, sessionId: session.id, lapsed: false };
  }
  // #1617 B — a LAPSED session may be resumed by its holder-driver's act. This
  // only decides that it MAY; the caller resumes it as part of the act itself
  // (#1625 review, Baloo P2-1), so a refused act resumes nothing.
  if (!(await mayResumeOwnLapsedSession(ctx, session.id))) return null;
  return { workerId: session.workerId, appId: session.appId, sessionId: session.id, lapsed: true };
}

/**
 * #1616 (QHR = A, Holger 2026-12-15): why a chat read did or did not move the caller's OWN read mark. Carries only the
 * caller's own state; a read with no own live Worker session is NOT_APPLICABLE, never another worker's position.
 * - ADVANCED: the mark moved (the read position, or on an own mentions read delivered-through).
 * - ALREADY_CURRENT: a contiguous forward read that ended at or below the mark.
 * - GAP: `sinceSeq` is past the mark; a skipped interval is not evidence it was consumed.
 * - BEFORE_WINDOW / OFFSET / NO_LIMIT / CURSORLESS: a backward window, a nonzero offset, a count-only read, a newest-page read.
 * - FILTERED: a reply, team-tag or untagged window, or a mentions filter that is not this worker's own reach.
 * - ENCRYPTED, ALL_TICKER: a mentions read in an encrypted channel, or under an ALL-relevance ticker covering a full attendance.
 * - DEFERRED: the caller asked to acknowledge later (`advanceReadState: false`).
 * - NOT_ATTENDING: the session's worker has no readable, non-POST attendance of the channel.
 * - CHANNEL_CHANGED: the channel was recreated or removed while the read ran; no position is reported.
 * - NOT_APPLICABLE: no own live Worker session drove this read (none presented, not the caller's, a refused revive, a session that ended while the read ran, or lost authority).
 * - FAILED: the cursor write failed; the page stands and nothing is known about the mark.
 */
export type ReadMarkReason =
  | 'ADVANCED' | 'ALREADY_CURRENT' | 'GAP' | 'BEFORE_WINDOW' | 'OFFSET' | 'NO_LIMIT' | 'CURSORLESS' | 'FILTERED'
  | 'ENCRYPTED' | 'ALL_TICKER' | 'DEFERRED' | 'NOT_ATTENDING' | 'CHANNEL_CHANGED' | 'NOT_APPLICABLE' | 'FAILED';

/** What a chat read reports about the caller's own read mark (#1616). Both positions are null when none is known. */
export type ReadMarkReport = { moved: boolean; reason: ReadMarkReason; readPosition: number | null; deliveredThrough: number | null };

/** What each reason tells a worker to do, for a text surface (the MCP read prints this line, #1616). */
const READ_MARK_ADVICE: Record<ReadMarkReason, string> = {
  ADVANCED: 'moved',
  ALREADY_CURRENT: 'not moved: this read ended at or below the mark',
  GAP: 'not moved: this read began past the mark (a gap), so skipped messages are not counted as read; read again with sinceSeq set to the read position (a mentions read: the larger of the read position and delivered-through), or mark it explicitly',
  BEFORE_WINDOW: 'not moved: a beforeSeq (backward) window never moves it',
  OFFSET: 'not moved: a read with an offset never moves it',
  NO_LIMIT: 'not moved: a read with a limit of 0 or less never moves it',
  CURSORLESS: 'not moved: a read without sinceSeq (and without an explicit offset of 0) returns the newest page and never moves it',
  FILTERED: 'not moved: a filtered window (reply, team tag, untagged, or not your own mentions) never moves it',
  ENCRYPTED: 'not moved: a mentions read in an encrypted channel never moves it',
  ALL_TICKER: 'not moved: an ALL-relevance ticker covers this channel, so a mentions page does not cover what is due',
  DEFERRED: 'not moved: you deferred the acknowledgement (advanceReadState false)',
  NOT_ATTENDING: 'not moved: your worker has no readable attendance of this channel',
  CHANNEL_CHANGED: 'not moved: the channel was recreated or removed during the read',
  NOT_APPLICABLE: 'not applicable: no live session of yours drove this read, or the session was refused (revive refused, ended during the read, authority lost), so no mark is reported',
  FAILED: 'unknown: the mark write failed (the page is unaffected)',
};

/** One text line stating a read's mark verdict, with where the mark stands (#1616). */
export function describeReadMark(m: ReadMarkReport): string {
  // #8520: a standing-reporting reason with no read position. When delivered-through was read, the standing read worked, so a
  // position above 0 is stored under another or unknown incarnation of the channel. When neither was read, the standing
  // read failed or the channel row is gone: say the positions could not be read, not a cause we do not know.
  const noPosition = m.readPosition == null && !READ_MARK_NO_STANDING.has(m.reason);
  const otherIncarnation = noPosition && m.deliveredThrough != null;
  const advice = m.reason === 'GAP' && noPosition
    ? `not moved: this read began past the mark (a gap), so skipped messages are not counted as read; your read position is unknown${otherIncarnation ? ' (stored under another incarnation of the channel)' : ''}, so read again with sinceSeq 0, which is never a gap, or mark it explicitly`
    : READ_MARK_ADVICE[m.reason];
  const at = [
    m.readPosition != null ? `read position #${m.readPosition}` : otherIncarnation ? 'read position unknown' : noPosition ? 'positions could not be read' : null,
    m.deliveredThrough != null ? `delivered-through #${m.deliveredThrough}` : null,
  ].filter(Boolean).join(', ');
  return `read mark ${m.reason}: ${advice}${at ? ` (${at})` : ''}`;
}

/** The report for a read that no own live Worker session drove. */
export const READ_MARK_NOT_APPLICABLE: ReadMarkReport = { moved: false, reason: 'NOT_APPLICABLE', readPosition: null, deliveredThrough: null };
/** The report for a read whose cursor write threw: the page stands, the mark is unknown. */
export const READ_MARK_FAILED: ReadMarkReport = { moved: false, reason: 'FAILED', readPosition: null, deliveredThrough: null };
/** The report for a read whose channel was recreated or removed while it ran: no position is reported. */
export const READ_MARK_CHANNEL_CHANGED: ReadMarkReport = { moved: false, reason: 'CHANNEL_CHANGED', readPosition: null, deliveredThrough: null };

/** Reasons after which no position of this worker in this channel is reported. */
const READ_MARK_NO_STANDING: ReadonlySet<ReadMarkReason> = new Set(['NOT_APPLICABLE', 'NOT_ATTENDING', 'CHANNEL_CHANGED', 'FAILED']);

type ReadWindow = { beforeSeq?: number | null; offset?: number | null; limit?: number | null; sinceSeq?: number | null };

/** A window that is never a contiguous forward page, as the reason it refuses; null when the window qualifies. */
function windowRefusal(a: ReadWindow, opts: { needsSince: boolean }): ReadMarkReason | null {
  if (a.beforeSeq != null) return 'BEFORE_WINDOW';
  if ((a.offset ?? 0) !== 0) return 'OFFSET';
  if ((a.limit ?? 1) <= 0) return 'NO_LIMIT';
  // #1536: no cursor and no offset selects the newest page; a mentions read always needs its cursor.
  if (a.sinceSeq == null && (opts.needsSince || a.offset == null)) return 'CURSORLESS';
  return null;
}

/** Team-tag, reply and untagged reads are partial windows, never a contiguous tail acknowledgement. */
const isFilteredWindow = (a: { replyToSeq?: number | null; teamHeadRef?: string | null; teamHeadRefs?: string[] | null; untagged?: boolean | null }): boolean =>
  a.replyToSeq != null || a.teamHeadRef != null || (a.teamHeadRefs?.length ?? 0) > 0 || a.untagged != null;

/** The caller's own marks in a channel, for the report: the read position and delivered-through of this incarnation. */
async function standingMarks(db: Context['db'], workerId: string, channelId: string): Promise<{ readPosition: number | null; deliveredThrough: number | null }> {
  // ONE statement: this runs on every chat read of an own session, and the db-ops budget (#7101) counts each query.
  // A cursor label (#2181) is current when it equals the channel's incarnation; an unlabelled (NULL) legacy cursor is
  // current only while the channel was never recreated (incarnation 1). Under another label no position is claimed.
  const [row] = await db.$queryRaw<Array<{ has_row: boolean; stored_zero: boolean; read_position: number | null; delivered_through: number | null }>>`
    SELECT
      EXISTS (SELECT 1 FROM channel_read_states rs WHERE rs.worker_id = ${workerId} AND rs.channel_id = c.id) AS has_row,
      EXISTS (SELECT 1 FROM channel_read_states rs WHERE rs.worker_id = ${workerId} AND rs.channel_id = c.id AND rs.last_seen_seq = 0) AS stored_zero,
      (SELECT rs.last_seen_seq FROM channel_read_states rs
         WHERE rs.worker_id = ${workerId} AND rs.channel_id = c.id
           AND (rs.channel_incarnation = c.incarnation OR (rs.channel_incarnation IS NULL AND c.incarnation = 1)) LIMIT 1) AS read_position,
      (SELECT d.delivered_through_seq FROM worker_delivery_channels d
         WHERE d.worker_id = ${workerId} AND d.channel_id = c.id AND d.channel_incarnation = c.incarnation) AS delivered_through
    FROM channels c WHERE c.id = ${channelId} AND c.deleted_at IS NULL`;
  // No channel row: no position is known, and none is invented.
  if (!row) return { readPosition: null, deliveredThrough: null };
  // No row at all is a mark at 0, and so is a stored 0 under any label or none (#8520, cor:dmo:090:06, cor:agt:100:01): 0 is
  // the lowest position, so it holds whichever incarnation it came from (the row `stampChannelCheck` makes records a check,
  // not a position). A stored position above 0 under another or unknown label is of unknown standing: null.
  const readPosition = row.read_position ?? (!row.has_row || row.stored_zero ? 0 : null);
  return { readPosition, deliveredThrough: row.delivered_through ?? 0 };
}

type ReadArgs = {
  channelId: string;
  capturedHead: number;
  sessionRef?: string | null;
  /** Only false defers acknowledgement; session ownership and heartbeat still run. */
  advanceReadState?: boolean | null;
  sinceSeq?: number | null;
  beforeSeq?: number | null;
  mentionsRef?: string | null;
  replyToSeq?: number | null;
  teamHeadRef?: string | null;
  teamHeadRefs?: string[] | null;
  untagged?: boolean | null;
  limit?: number | null;
  offset?: number | null;
  /** #2181: the incarnation the page was pinned to; when set, every effect below runs in ONE fenced transaction. */
  expectedIncarnation?: number | null;
  page: { items: Array<{ seq: number }>; total: number };
};

/**
 * Advance only a contiguous forward page. A skipped offset, cursor-less tail,
 * backward window, count-only read, or sinceSeq gap is not evidence that the
 * unseen interval was consumed. An unfiltered page moves the read position; an
 * own mentions page moves delivered-through instead (#2018, see
 * {@link advanceOwnMentionsRead}). Returns the read position after an advance, else null;
 * {@link reportOwnChannelRead} says why a read did not move it (#1616).
 */
export async function maybeAdvanceOwnChannelRead(ctx: Context, args: ReadArgs): Promise<number | null> {
  const r = await reportOwnChannelRead(ctx, args);
  return r.reason === 'ADVANCED' || r.reason === 'ALREADY_CURRENT' ? r.readPosition : null;
}

/**
 * #1616 — {@link maybeAdvanceOwnChannelRead} with its verdict kept: whether the caller's own mark moved, why not, and
 * where it stands. The side effects are exactly those of the advance; the standing marks are read after them.
 */
export async function reportOwnChannelRead(ctx: Context, args: ReadArgs): Promise<ReadMarkReport> {
  const sessionRef = args.sessionRef?.trim() || ctx.sessionId?.trim();
  if (!sessionRef) return READ_MARK_NOT_APPLICABLE;
  // #1540 (Codex P1 on #1542): EVERY successful read through an owned, live
  // session is its driver driving it, whether or not the page qualifies to
  // advance the cursor below. Resolving the session first runs the keep-alive
  // in `ownLiveSessionWorker` before the eligibility returns, so a driver that
  // reads only newest pages, mention filters or backward windows stays live.
  const session = await ownLiveSessionWorker(ctx, sessionRef);
  if (!session) {
    await recordCheckMiss(ctx.db, { channelId: args.channelId, sessionId: sessionRef, reason: 'SESSION_NOT_OWN_LIVE', via: 'read' });
    return READ_MARK_NOT_APPLICABLE;
  }
  const reason = await decideOwnChannelRead(ctx, session, args);
  if (READ_MARK_NO_STANDING.has(reason)) return { moved: false, reason, readPosition: null, deliveredThrough: null };
  // The decision above has already committed its effects: a failing position read must not turn into FAILED ("the write
  // failed"), so it keeps the decided verdict and reports no positions.
  const standing = await standingMarks(ctx.db, session.workerId, args.channelId).catch((error) => {
    console.warn('[reportOwnChannelRead] standing marks unavailable:', error);
    return { readPosition: null, deliveredThrough: null };
  });
  return { moved: reason === 'ADVANCED', reason, ...standing };
}

async function decideOwnChannelRead(
  ctx: Context,
  session: { workerId: string; appId: string; sessionId: string; lapsed: boolean },
  args: ReadArgs,
): Promise<ReadMarkReason> {
  // #2181: a pinned read decides revive, check stamp and cursor/mentions advance in one transaction behind the
  // incarnation fence. The live-session heartbeat above is the one effect that stays independent of it.
  if (args.expectedIncarnation != null) return advanceOwnChannelReadFenced(ctx, session, args, args.expectedIncarnation);
  // #1617 B — the page has been served, so the read (the act) succeeded:
  // resume now. A refusal under the lock leaves the cursor where it was.
  // Placed BEFORE the #1628 opt-out: a read that declines the cursor advance
  // is still driving the session, so it still resumes it.
  if (session.lapsed && !(await reviveOwnLapsedSession(ctx, session.sessionId))) {
    await recordCheckMiss(ctx.db, { channelId: args.channelId, sessionId: session.sessionId, reason: 'SESSION_REVIVE_REFUSED', via: 'read' });
    return 'NOT_APPLICABLE';
  }
  // #2138 §3.1: a read of the team channel through the worker's OWN session is a check, whatever it returned and
  // whether or not it moves the cursor; another channel's read stamps nothing (stampChannelCheck).
  if (!(await stampChannelCheck(ctx.db, session.workerId, args.channelId))) {
    const why = await diagnoseNoStamp(ctx.db, session.workerId, args.channelId);
    if (why) await recordCheckMiss(ctx.db, { channelId: args.channelId, sessionId: session.sessionId, reason: why, via: 'read' });
  }
  // #1628: attribution is activity even when the caller will acknowledge only
  // after validating and delivering the page. Never skip the heartbeat above.
  if (args.advanceReadState === false) return 'DEFERRED';
  if (isFilteredWindow(args)) return 'FILTERED';
  if (args.mentionsRef) return advanceOwnMentionsRead(ctx, session, args);
  const refused = windowRefusal(args, { needsSince: false });
  if (refused) return refused;
  return advanceUnfilteredRead(ctx, ctx.db, session.workerId, args);
}

/** The unfiltered-page cursor advance; `db` is the fenced transaction for a pinned read. */
async function advanceUnfilteredRead(
  ctx: Context,
  db: Context['db'],
  workerId: string,
  args: {
    channelId: string; capturedHead: number; sinceSeq?: number | null; offset?: number | null;
    page: { items: Array<{ seq: number }>; total: number };
  },
): Promise<ReadMarkReason> {
  const view = await resolveRegister(db, { attendee: { workerId }, actor: ctx });
  const row = view?.rows.find((r) => r.channel.id === args.channelId);
  if (!row || row.entry.role === 'POST' || !row.canRead || row.channel.deleted) return 'NOT_ATTENDING';
  const seen = row.readState?.lastSeenSeq ?? 0;
  if (args.sinceSeq != null && args.sinceSeq > seen) return 'GAP';
  const exhausted = args.page.total <= args.page.items.length;
  const visible = args.page.items.reduce((max, item) => Math.max(max, item.seq), seen);
  let through = exhausted ? args.capturedHead : visible;
  // A backfilled pre-#919 Channel can hold DUPLICATE seq values, and a partial
  // page can end midway through one: advancing to it would hide the unread
  // sibling forever (#1362 review, Codex P1). Stop one short when the Channel
  // has more rows at the edge seq than this page returned.
  if (!exhausted && visible > seen && row.channel.hostMemoryId) {
    const returnedAtEdge = args.page.items.filter((item) => item.seq === visible).length;
    const atEdge = await db.node.count({
      where: {
        memoryId: row.channel.hostMemoryId,
        loc: { startsWith: escapePrismaLikePattern(`${row.channel.loc}:messages:`) },
        nodeType: 'chat-message',
        deletedAt: null,
        seq: visible,
      },
    });
    if (atEdge > returnedAtEdge) through = visible - 1;
  }
  through = Math.min(args.capturedHead, through);
  if (through <= seen) return 'ALREADY_CURRENT';
  const now = await advanceReadState(db as never, { workerId }, args.channelId, through);
  return now > seen ? 'ADVANCED' : 'ALREADY_CURRENT';
}

/**
 * #2181 — a PINNED read's effects, decided in one transaction behind {@link fenceChannelIncarnation}: the lapsed-session
 * revive, the check stamp and the cursor / mentions advance commit together or not at all, so a refused read changes no
 * cursor, mark, stamp or revive. The live-session heartbeat already ran and stays independent.
 */
async function advanceOwnChannelReadFenced(
  ctx: Context,
  session: { workerId: string; appId: string; sessionId: string; lapsed?: boolean },
  args: ReadArgs,
  expected: number,
): Promise<ReadMarkReason> {
  // #8565 (cor:dmo:090:06, cor:agt:080:16, cor:agt:080:04): a pinned read refuses every filtered window exactly as the unpinned path does,
  // on the mentions branch too: a filtered window moves no read position and no delivered-through, and the read still counts as a check
  // (the fenced transaction below keeps the revive and the stamp).
  if (args.advanceReadState !== false && !isFilteredWindow(args) && args.mentionsRef) {
    return advanceOwnMentionsRead(ctx, session, args, { expected });
  }
  const out = await ctx.db.$transaction(async (tx) => {
    const effects = await fencedCheckEffects(ctx, tx, session, args.channelId, expected);
    if (effects.refused) return { effects, reason: 'NOT_APPLICABLE' as ReadMarkReason };
    if (args.advanceReadState === false) return { effects, reason: 'DEFERRED' as ReadMarkReason };
    if (isFilteredWindow(args)) return { effects, reason: 'FILTERED' as ReadMarkReason };
    const refused = windowRefusal(args, { needsSince: false });
    return { effects, reason: refused ?? await advanceUnfilteredRead(ctx, tx as never, session.workerId, args) };
  });
  await recordFencedMisses(ctx, session, args.channelId, out.effects);
  return out.reason;
}

type FencedEffects = { refused: boolean; stamped: boolean };

/**
 * #2181 — the deciding session check, inside the fenced transaction: a session that was live when the request arrived may
 * have ended while the transaction waited for the Channel row, so it is revalidated here (worker, then session rows
 * FOR SHARE, the lifecycle order the mentions mark uses) before any effect; a lapsed one is resumed here instead.
 */
async function sessionEligibleInTx(
  ctx: Context,
  tx: Prisma.TransactionClient,
  session: { workerId: string; appId: string; sessionId: string; lapsed?: boolean },
): Promise<boolean> {
  if (session.lapsed) return resumeOwnLapsedSessionInTx(ctx, tx, session.sessionId);
  await tx.$queryRaw`SELECT id FROM workers WHERE id = ${session.workerId} FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${session.sessionId} FOR SHARE`;
  const live = await ownLiveSessionWorker({ ...ctx, db: tx as never }, session.sessionId, session.appId, { readOnly: true });
  return !!live && !live.lapsed && live.workerId === session.workerId;
}

/**
 * Fence, then check (or revive) the session and, unless the caller stamps later, stamp the check, all inside the caller's
 * transaction. `stamp: false` is for a transaction that must take other locks first (the mentions mark takes the worker's
 * wake lock before it touches the read-state row, as every other writer does).
 */
async function fencedCheckEffects(
  ctx: Context,
  tx: Prisma.TransactionClient,
  session: { workerId: string; appId: string; sessionId: string; lapsed?: boolean },
  channelId: string,
  expected: number,
  opts: { stamp?: boolean } = {},
): Promise<FencedEffects> {
  await fenceChannelIncarnation(tx, channelId, expected);
  if (!(await sessionEligibleInTx(ctx, tx, session))) return { refused: true, stamped: false };
  if (opts.stamp === false) return { refused: false, stamped: false };
  return { refused: false, stamped: await stampChannelCheck(tx as never, session.workerId, channelId) };
}

/** The log-only diagnostics for a fenced read, after it committed (never inside the fenced transaction). */
async function recordFencedMisses(
  ctx: Context,
  session: { workerId: string; sessionId: string },
  channelId: string,
  effects: FencedEffects,
): Promise<void> {
  if (effects.refused) {
    await recordCheckMiss(ctx.db, { channelId, sessionId: session.sessionId, reason: 'SESSION_REVIVE_REFUSED', via: 'read' });
  } else if (!effects.stamped) {
    const why = await diagnoseNoStamp(ctx.db, session.workerId, channelId);
    if (why) await recordCheckMiss(ctx.db, { channelId, sessionId: session.sessionId, reason: why, via: 'read' });
  }
}

/**
 * #2018 (S2, D-2026-10-16-001; cor:agt:080:16 as V1 rewrites it): a worker's OWN mentions read counts as delivery of
 * what it returned. It raises delivered-through, and on a mention-only attendance the read position too (ruling A), in
 * one transaction under the worker's wake lock, ONLY when every one of these holds; otherwise nothing moves:
 * - the page was filtered by exactly this worker's reach (`mentionsWorkerOf`, recorded by the read itself);
 * - a forward read: `sinceSeq` given, no `beforeSeq`, offset 0, limit > 0 (the caller checked `advanceReadState`);
 * - the session is still this worker's own live session, and its driver still participates in the App;
 * - the register still gives the worker a readable, non-POST attendance of the channel;
 * - no gap: `sinceSeq` <= max(read, delivered) for this channel's live incarnation, the floor due-ness uses;
 * - a plaintext channel (R13/R43 exclude encrypted team chat from S1/S2), still the incarnation the page was read from;
 * - no ALL-relevance ticker covers a full attendance of the channel: there any message is due (`dueWakes` subAll), so a
 *   mentions page does not cover what is due.
 * It raises to the highest seq the page returned, or to the captured head when the page holds every reaching message
 * above `sinceSeq`, never past the head captured before the read, and one short at a duplicate-seq edge.
 *
 * Decided under the mark's own locks (Dara P2-1 on #2101), the #2102 self-arm fence: the App's authority anchors
 * shared (register writers hold them exclusively), the caller's membership, worker and session rows FOR SHARE (session
 * end), the App's `tickers:` lock shared (ticker create/edit/settings) and its live ticker rows FOR SHARE (subscribe;
 * no ticker writer takes a wake lock), then the wake lock. Every condition is re-read after the wake lock, so a change that committed after the
 * preflight is seen and one that arrives later waits for these marks. The preflight only shapes `through`.
 */
async function advanceOwnMentionsRead(
  ctx: Context,
  session: { workerId: string; appId: string; sessionId: string; lapsed?: boolean },
  args: {
    channelId: string; capturedHead: number; sinceSeq?: number | null; beforeSeq?: number | null;
    limit?: number | null; offset?: number | null; page: { items: Array<{ seq: number }>; total: number };
  },
  /**
   * #2181: a PINNED read. The fence, the lapsed-session revive and the check stamp then run in this method's own
   * transaction (or, when the page does not qualify, in a plain fenced one), so a refused read changes nothing.
   */
  fence?: { expected: number },
): Promise<ReadMarkReason> {
  const { workerId, appId } = session;
  const bail = async (reason: ReadMarkReason): Promise<ReadMarkReason> => {
    if (!fence) return reason;
    const effects = await ctx.db.$transaction((tx) => fencedCheckEffects(ctx, tx, session, args.channelId, fence.expected));
    await recordFencedMisses(ctx, session, args.channelId, effects);
    return effects.refused ? 'NOT_APPLICABLE' : reason;
  };
  if (mentionsWorkerOf(args.page) !== workerId) return bail('FILTERED');
  const refused = windowRefusal(args, { needsSince: true });
  if (refused) return bail(refused);
  const read = await ctx.db.channel.findFirst({
    where: { id: args.channelId, deletedAt: null },
    select: { incarnation: true, memoryId: true, loc: true },
  });
  const app = await ctx.db.app.findUnique({ where: { id: appId }, select: { organizationId: true, ownerUserId: true } });
  if (!read) return bail('CHANNEL_CHANGED');
  if (!app) return bail('NOT_APPLICABLE');
  const exhausted = args.page.total <= args.page.items.length;
  const visible = args.page.items.reduce((max, item) => Math.max(max, item.seq), 0);
  let through = exhausted ? args.capturedHead : visible;
  if (!exhausted && visible > 0) {
    // A duplicate seq at the page edge (a backfilled pre-#919 Channel): stop one short, as the unfiltered path does.
    // Only shapes `through`; whether the worker may read the channel at all is decided under the locks below.
    const returnedAtEdge = args.page.items.filter((item) => item.seq === visible).length;
    const atEdge = await ctx.db.node.count({
      where: {
        memoryId: read.memoryId,
        loc: { startsWith: escapePrismaLikePattern(`${read.loc}:messages:`) },
        nodeType: 'chat-message', deletedAt: null, seq: visible,
      },
    });
    if (atEdge > returnedAtEdge) through = visible - 1;
  }
  through = Math.min(args.capturedHead, through);
  const sinceSeq = args.sinceSeq as number; // windowRefusal above refused a null cursor
  const anchors: AuthorityAnchor[] = [
    { kind: 'app', id: appId },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    { kind: 'memory', id: read.memoryId },
  ];

  let fencedEffects: FencedEffects | null = null;
  try {
    const advanced = await withAuthorizedTx(ctx, anchors, async () => undefined, async (tx, txCtx): Promise<ReadMarkReason> => {
      if (fence) {
        fencedEffects = await fencedCheckEffects(ctx, tx, session, args.channelId, fence.expected, { stamp: false });
        if (fencedEffects.refused) return 'NOT_APPLICABLE';
      }
      if (ctx.userId) {
        await tx.$queryRaw`SELECT user_id FROM app_members WHERE app_id = ${appId} AND user_id = ${ctx.userId} FOR SHARE`;
        if (app.organizationId) {
          await tx.$queryRaw`SELECT user_id FROM org_members WHERE organization_id = ${app.organizationId} AND user_id = ${ctx.userId} FOR SHARE`;
        }
      }
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${workerId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${session.sessionId} FOR SHARE`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`tickers:${appId}`}, 0))`;
      await tx.$queryRaw`SELECT id FROM tickers WHERE app_id = ${appId} AND deleted_at IS NULL FOR SHARE`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wake:' + workerId}, 0))`;
      // #2181: the check stamp locks the read-state row, so it comes only after the wake lock (wake lock, then read-state
      // row, as acknowledgeDeliveryBatches and the unpinned mentions mark take them).
      if (fence && fencedEffects) fencedEffects = { refused: false, stamped: await stampChannelCheck(tx as never, workerId, args.channelId) };

      // Read-only: the heartbeat already ran outside (maybeAdvanceOwnChannelRead); an UPDATE of the session row here
      // would wait on another reader's FOR SHARE while that reader waits on this wake lock (George P2 on 8ed33339).
      const live = await ownLiveSessionWorker(txCtx, session.sessionId, appId, { readOnly: true });
      if (!live || live.lapsed || live.workerId !== workerId) return 'NOT_APPLICABLE';
      const view = await resolveRegister(tx as never, { attendee: { workerId }, actor: txCtx });
      const row = view?.rows.find((r) => r.channel.id === args.channelId);
      if (!row || row.entry.role === 'POST' || !row.canRead || row.channel.deleted) return 'NOT_ATTENDING';
      const channel = await tx.channel.findFirst({
        where: { id: args.channelId, deletedAt: null },
        select: { incarnation: true, memory: { select: { isEncrypted: true } } },
      });
      if (!channel || channel.incarnation !== read.incarnation) return 'CHANNEL_CHANGED';
      if (channel.memory.isEncrypted) return 'ENCRYPTED';
      if (!row.entry.mentionOnly) {
        const allTicker = await tx.tickerSubscription.findFirst({
          where: {
            workerId, endedAt: null,
            ticker: { deletedAt: null, enabled: true, relevance: { not: 'MENTIONS' }, OR: [{ channelIds: { isEmpty: true } }, { channelIds: { has: args.channelId } }] },
          },
          select: { id: true },
        });
        if (allTicker) return 'ALL_TICKER';
      }
      const d = await tx.workerDeliveryChannel.findUnique({ where: { workerId_channelId: { workerId, channelId: args.channelId } } });
      const delivered = d && d.channelIncarnation === channel.incarnation ? d.deliveredThroughSeq : 0;
      const seen = (await tx.channelReadState.findFirst({ where: { workerId, channelId: args.channelId }, select: { lastSeenSeq: true } }))?.lastSeenSeq ?? 0;
      if (sinceSeq > Math.max(seen, delivered)) return 'GAP';
      if (through <= delivered) return 'ALREADY_CURRENT';
      const s = await tx.session.findUnique({ where: { id: session.sessionId }, select: { userId: true } });
      await raiseDeliveryMark(tx, { workerId, channelId: args.channelId, incarnation: channel.incarnation, through }, toNaiveUtc(new Date()), {
        ackedByUserId: s?.userId ?? ctx.userId ?? null, ackedByWorkerId: workerId, ackedByAppKeyId: null,
      });
      await raiseReadIfMentionOnly(tx, { workerId, channelId: args.channelId, through });
      return 'ADVANCED';
    });
    if (fencedEffects) await recordFencedMisses(ctx, session, args.channelId, fencedEffects);
    return advanced;
  } catch (e) {
    // Authority gone under the anchors (an App, org, memory or user deleted): the page stands, no mark moves.
    if (e instanceof Error && e.message === 'Forbidden') return 'NOT_APPLICABLE';
    throw e;
  }
}

export async function markOwnTeamChatRead(
  ctx: Context,
  args: { appRef: string; channelRef?: string | null; sessionRef: string; seq: number; expectedIncarnation?: number | null },
): Promise<{ workerId: string; channelId: string; lastSeenSeq: number; channelIncarnation: number; cursorIncarnation: number | null }> {
  const app = await resolvePilotApp(ctx, args.appRef);
  const session = await ownLiveSessionWorker(ctx, args.sessionRef, app.id);
  if (!session) {
    // DY-5: say so when the reason is dormancy, keeping the code clients rebind on. #5000: any other refusal names its
    // condition too (a code, never another worker or session).
    const decision = await lapsedResumeDecision(ctx, args.sessionRef.trim());
    if (decision.verdict === 'DORMANT') {
      fail(
        'That session is DORMANT: idle past its App\'s dormancy threshold, so no agent act resumes it. ' +
          'Its holder must start a new session for this worker.',
        'SESSION_NOT_LIVE',
        { reason: 'DORMANT' },
      );
    }
    fail('That session is not one of your live Worker sessions in this App.', 'SESSION_NOT_LIVE', decision.verdict === 'OK' ? undefined : { reason: decision.reason });
  }
  const { workerId } = session;
  // The caller names the Channel. The MCP tool resolves an OMITTED channel to
  // the one its convenience read serves (locateTeamChatChannel), which need
  // not be App.defaultChannel; defaulting to that here marked the wrong
  // Channel after a read of the other one (#1362 review, Copilot).
  const channelRef = args.channelRef?.trim();
  const channelId = channelRef ? await resolveChannelRefId(ctx.db, channelRef) : null;
  if (!channelId) fail('No readable registered Channel matches.', 'CHANNEL_NOT_FOUND');
  const view = await resolveRegister(ctx.db, { attendee: { workerId }, actor: ctx });
  const row = view?.rows.find((r) => r.channel.id === channelId);
  if (!row || row.entry.role === 'POST' || !row.canRead || row.channel.deleted) {
    fail('No readable registered Channel matches.', 'CHANNEL_NOT_FOUND');
  }
  if (!Number.isInteger(args.seq) || args.seq < 0) fail('seq must be a non-negative integer.', 'BAD_USER_INPUT');
  // A pinned mark decides the watermark under the Channel lock (below), after the incarnation compare, so a recreated
  // Channel's lower watermark cannot turn a stale mark into SEQ_BEYOND_WATERMARK.
  if (args.expectedIncarnation == null && args.seq > row.channel.lastSeq) {
    fail(`seq ${args.seq} is beyond the Channel watermark (${row.channel.lastSeq}).`, 'SEQ_BEYOND_WATERMARK', { lastSeq: row.channel.lastSeq });
  }
  // #2181: a PINNED mark decides everything in one transaction behind the Channel-row fence: the register right and the
  // watermark are re-read under the lock, the lapsed session resumes, the cursor moves and the check is stamped, or
  // nothing happens. An OMITTED expectedIncarnation keeps the unfenced path below (documented, not a safe mode).
  if (args.expectedIncarnation != null) {
    const expected = args.expectedIncarnation;
    const done = await ctx.db.$transaction(async (tx) => {
      await fenceChannelIncarnation(tx, row.channel.id, expected);
      const locked = await resolveRegister(tx as never, { attendee: { workerId }, actor: ctx });
      const lockedRow = locked?.rows.find((r) => r.channel.id === channelId);
      if (!lockedRow || lockedRow.entry.role === 'POST' || !lockedRow.canRead || lockedRow.channel.deleted) {
        fail('No readable registered Channel matches.', 'CHANNEL_NOT_FOUND');
      }
      if (args.seq > lockedRow.channel.lastSeq) {
        fail(`seq ${args.seq} is beyond the Channel watermark (${lockedRow.channel.lastSeq}).`, 'SEQ_BEYOND_WATERMARK', { lastSeq: lockedRow.channel.lastSeq });
      }
      if (!(await sessionEligibleInTx(ctx, tx, session))) {
        fail('That session is not one of your live Worker sessions in this App.', 'SESSION_NOT_LIVE');
      }
      const lastSeenSeq = await advanceReadState(tx as never, { workerId }, row.channel.id, args.seq);
      const stamped = await stampChannelCheck(tx as never, workerId, row.channel.id);
      const label = await tx.$queryRaw<Array<{ channel_incarnation: number | null }>>`
        SELECT channel_incarnation FROM channel_read_states WHERE worker_id = ${workerId} AND channel_id = ${row.channel.id}`;
      return { lastSeenSeq, stamped, cursorIncarnation: label[0]?.channel_incarnation ?? null };
    });
    if (!done.stamped) {
      const why = await diagnoseNoStamp(ctx.db, workerId, row.channel.id);
      if (why) await recordCheckMiss(ctx.db, { channelId: row.channel.id, sessionId: session.sessionId, reason: why, via: 'mark' });
    }
    return { workerId, channelId: row.channel.id, lastSeenSeq: done.lastSeenSeq, channelIncarnation: expected, cursorIncarnation: done.cursorIncarnation };
  }
  // #1617 B — a lapsed session resumes in the SAME transaction as the cursor
  // write (#1625 review, Baloo P2-1): both commit, or neither does.
  const lastSeenSeq = session.lapsed
    ? await ctx.db.$transaction(async (tx) => {
        if (!(await resumeOwnLapsedSessionInTx(ctx, tx, session.sessionId))) {
          fail('That session is not one of your live Worker sessions in this App.', 'SESSION_NOT_LIVE');
        }
        return advanceReadState(tx as never, { workerId }, row.channel.id, args.seq);
      })
    : await advanceReadState(ctx.db, { workerId }, row.channel.id, args.seq);
  // #2138 §3.1: a mark-read through the worker's own session is a check (even one that moves nothing). Stamped last, so a
  // refused call above, or a resume refused inside its transaction, is not one.
  if (!(await stampChannelCheck(ctx.db, workerId, row.channel.id))) {
    const why = await diagnoseNoStamp(ctx.db, workerId, row.channel.id);
    if (why) await recordCheckMiss(ctx.db, { channelId: row.channel.id, sessionId: session.sessionId, reason: why, via: 'mark' });
  }
  const state = await readStateIncarnations(ctx.db, { workerId }, row.channel.id);
  return { workerId, channelId: row.channel.id, lastSeenSeq, ...state };
}
