/**
 * amalit-server#9907, slice A (hrn:node:hadronmemory.com:specs:cor:aut:030:01, QATD/QATL): a platform administrator asks to
 * remove a provider sign-in a person lost, and it takes effect after a notice period unless the person, or an
 * administrator, stops it. Slice A is the request, the notice, the stop and the never-changed record; slice B is the job
 * that takes effect (`processDueSignInRemovals`, started by `authJobs`' `signInRemovals`).
 *
 * Design: ama:node:hadronmemory.com:hadron-dev-team-lionel:designs:amalit-server-9907-slice-a, with the security design seat's
 * changes (ama:node:hadronmemory.com:hadron-dev-team-shared:sprints:current:reviews:amalit-server-9907:ruth-design-slice-a).
 *
 * - The record is insert-only (`sign_in_removal_events`; a trigger refuses update and delete). State is derived: a request is
 *   OPEN while it has a `requested` row and no other row with its id; no column holds a state.
 * - The administrator is judged on their row under the transaction (`assertLivePlatformAdmin`, FOR SHARE), before the target
 *   row is locked FOR UPDATE: a demotion orders against the request, and two administrators naming each other cannot
 *   deadlock except by that order (a deadlock abort is a retryable refusal, not a 500).
 * - The seven days are one constant, added to the database clock.
 * - "Another way in" is `anotherWayIn`, the predicate `mySignIns.canDisconnect` uses.
 * - A request whose notice cannot be sent is refused (no email address, no configured sender): the notice is how the real owner
 *   learns of it.
 */
import { GraphQLError } from 'graphql';
import { listPage, type ListPage, type ListWindow } from '../../../../shared/lib/listPage.js';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { notFoundError } from '../../../../shared/lib/refusals.js';
import { encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { isEmailSenderConfigured } from '../../auth/email.js';
import { assertLivePlatformAdmin } from './endAccess.js';
import { lockAuthorityAnchors } from '../auth/authorityAnchors.js';
import { clearedProviderColumns, forgetSignIns, type LinkProvider } from './records.js';
import { connectedSignIns } from './strongSignIns.js';
import { anotherWayIn } from './waysIn.js';

/** The notice period (days), added to the database clock when the request is recorded. */
export const SIGN_IN_REMOVAL_NOTICE_DAYS = 7;
/** Open requests: per account and provider, per administrator. Judged under the locks. */
export const MAX_OPEN_PER_ACCOUNT_PROVIDER = 1;
export const MAX_OPEN_PER_ADMINISTRATOR = 20;
/**
 * Requests per account in a window, open or ended (the events count, so a stop does not free a slot): one account cannot be
 * flooded with notices by a request, stop, request loop. Judged under the account's lock, by the database clock.
 */
export const MAX_REQUESTS_PER_ACCOUNT_WINDOW = 3;
export const REQUEST_WINDOW_HOURS = 24;
export const SIGN_IN_REMOVAL_REASON_MAX = 1000;

export type SignInRemovalState = 'OPEN' | 'STOPPED' | 'APPLIED' | 'DROPPED';

/** What an administrator sees of a request. Never given to the account's person. */
export interface SignInRemovalAdminView {
  id: string; userId: string; provider: LinkProvider; reason: string; requestedBy: string;
  requestedAt: Date; effectiveAt: Date; state: SignInRemovalState;
}
/**
 * The state of a request's notice, as support reads it (#10154). `WAITING`: the notice is not sent yet. `SENT`: sent, with its time
 * (the removal takes effect seven days after it). `SENT_TIME_UNKNOWN`: sent before `sent_at` existed; such a request is never due,
 * and support stops it and asks again. `NOT_DELIVERED`: failed, unavailable or without a notice row: the request is dropped at its date.
 */
export type SignInRemovalNoticeState = 'WAITING' | 'SENT' | 'SENT_TIME_UNKNOWN' | 'NOT_DELIVERED';

/** One open request in support's list: what an administrator sees of a request, and the state of its notice. Never the address. */
export interface SignInRemovalListItem extends SignInRemovalAdminView {
  notice: SignInRemovalNoticeState;
  noticeSentAt: Date | null;
  /** Its date has passed while its notice still waits to be sent: it stays open, and support should look. A flag, not a threshold. */
  waitingPastDate: boolean;
}

/** What the account's person sees of a request: no reason, no administrator. */
export interface SignInRemovalOwnView {
  id: string; provider: LinkProvider; requestedAt: Date; effectiveAt: Date; state: SignInRemovalState;
}

const refuse = (code: string, message: string) => new GraphQLError(message, { extensions: { code } });

/** Slice A refuses an account with no email address (slice C opens it), and a server that cannot send the notice. */
export const notAvailableYet = () => refuse('SIGN_IN_REMOVAL_NOT_AVAILABLE_YET', 'Removing this sign-in is not available yet for this account.');
const requestNotFound = () => notFoundError('SIGN_IN_REMOVAL_NOT_FOUND', 'Request not found');

interface EventRow {
  id: string; request_id: string; kind: string; account_user_id: string; provider: LinkProvider; actor_user_id: string | null;
  reason: string | null; effective_at: Date | null; occurred_at: Date;
}

/** A Postgres deadlock or serialization abort, as a refusal the caller may retry. */
function asRetryable(e: unknown): unknown {
  const msg = e instanceof Error ? e.message : '';
  const code = (e as { code?: unknown } | null)?.code;
  // Prisma's own write-conflict (P2034) and transaction-timeout (P2028) errors are retryable too.
  if (code === 'P2034' || code === 'P2028' || /deadlock detected|40P01|could not serialize/i.test(msg)) {
    return refuse('SIGN_IN_REMOVAL_RETRY', 'Another change to this account was in progress. Try again.');
  }
  return e;
}

function isUniqueViolation(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : '';
  return /23505|duplicate key|Unique constraint/i.test(msg);
}

async function openCount(tx: Prisma.TransactionClient, where: { account?: string; provider?: string; actor?: string }): Promise<number> {
  const [{ n }] = await tx.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*) AS n FROM sign_in_removal_events r
    WHERE r.kind = 'requested'
      AND (${where.account ?? null}::text IS NULL OR r.account_user_id = ${where.account ?? null})
      AND (${where.provider ?? null}::text IS NULL OR r.provider = ${where.provider ?? null})
      AND (${where.actor ?? null}::text IS NULL OR r.actor_user_id = ${where.actor ?? null})
      AND NOT EXISTS (SELECT 1 FROM sign_in_removal_events t WHERE t.request_id = r.request_id AND t.kind <> 'requested')`;
  return Number(n);
}

async function stateOf(tx: Prisma.TransactionClient, requestId: string): Promise<SignInRemovalState> {
  const [t] = await tx.$queryRaw<Array<{ kind: string }>>`
    SELECT kind FROM sign_in_removal_events WHERE request_id = ${requestId} AND kind <> 'requested'`;
  return !t ? 'OPEN' : t.kind === 'stopped' ? 'STOPPED' : t.kind === 'applied' ? 'APPLIED' : 'DROPPED';
}

const toOwn = (r: EventRow, state: SignInRemovalState): SignInRemovalOwnView => ({
  id: r.request_id, provider: r.provider, requestedAt: r.occurred_at, effectiveAt: r.effective_at!, state,
});
const toAdmin = (r: EventRow, state: SignInRemovalState): SignInRemovalAdminView => ({
  id: r.request_id, userId: r.account_user_id, provider: r.provider, reason: r.reason!, requestedBy: r.actor_user_id!,
  requestedAt: r.occurred_at, effectiveAt: r.effective_at!, state,
});

/**
 * Records a request to remove `provider` from `targetUserId`, as `actorUserId`. The caller (the door) has already judged the
 * caller (a person on a fresh sign-in) and the reason (trimmed, 1 to 1000, storable); the administrator role is judged again
 * here, under the transaction. Every refusal before the target is read is FORBIDDEN.
 */
export async function requestSignInRemoval(
  db: PrismaClient, args: { actorUserId: string; targetUserId: string; provider: LinkProvider; reason: string },
): Promise<SignInRemovalAdminView> {
  const { actorUserId, targetUserId, provider, reason } = args;
  const requestId = generateId();
  try {
    return await db.$transaction(async (tx) => {
      await assertLivePlatformAdmin(tx, actorUserId);
      if (targetUserId === actorUserId) {
        throw refuse('SIGN_IN_REMOVAL_OWN_ACCOUNT', 'An administrator removes their own sign-ins from their account page.');
      }
      // One administrator's count is taken under their own lock, so two parallel requests cannot pass the same count.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'sign-in-removal-admin:' + actorUserId}, 0))`;
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM users WHERE id = ${targetUserId} AND deleted_at IS NULL FOR UPDATE`;
      if (locked.length === 0) throw notFoundError('USER_NOT_FOUND', 'User not found');
      const user = await tx.user.findUniqueOrThrow({ where: { id: targetUserId } });
      if (await tx.userMerge.findUnique({ where: { sourceUserId: targetUserId }, select: { sourceUserId: true } })) {
        throw refuse('SIGN_IN_REMOVAL_ACCOUNT_MERGED', 'This account was merged into another.');
      }
      if (user.registrySuspendedAt) throw refuse('SIGN_IN_REMOVAL_ACCOUNT_SUSPENDED', 'This account is suspended.');
      const email = user.email?.trim() || null;
      if (!email || !isEmailSenderConfigured()) throw notAvailableYet();
      if (!connectedSignIns(user).includes(provider)) {
        throw refuse('SIGN_IN_REMOVAL_PROVIDER_NOT_CONNECTED', 'That sign-in is not connected to this account.');
      }
      if (!anotherWayIn(user, provider)) {
        throw refuse('SIGN_IN_REMOVAL_NO_OTHER_WAY_IN', 'The account would have no other way to sign in.');
      }
      if (await openCount(tx, { account: targetUserId, provider }) >= MAX_OPEN_PER_ACCOUNT_PROVIDER) {
        throw refuse('SIGN_IN_REMOVAL_ALREADY_OPEN', 'A removal of this sign-in is already requested.');
      }
      if (await openCount(tx, { actor: actorUserId }) >= MAX_OPEN_PER_ADMINISTRATOR) {
        throw refuse('SIGN_IN_REMOVAL_TOO_MANY_OPEN', 'Too many removals are open.');
      }
      const [{ n: recent }] = await tx.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM sign_in_removal_events
        WHERE kind = 'requested' AND account_user_id = ${targetUserId}
          AND occurred_at > (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(hours => ${REQUEST_WINDOW_HOURS}::int)`;
      if (Number(recent) >= MAX_REQUESTS_PER_ACCOUNT_WINDOW) {
        throw refuse('SIGN_IN_REMOVAL_TOO_MANY_REQUESTS', 'This account has had too many removal requests today. Try again later.');
      }
      const [row] = await tx.$queryRaw<EventRow[]>`
        -- One timestamp for both dates (#9970, chk_sign_in_removal_event_notice_gap): the notice runs exactly the days from the moment written.
        WITH t AS (SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS at)
        INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
        SELECT ${generateId()}, ${requestId}, 'requested', ${targetUserId}, ${provider}, ${actorUserId}, 'administrator', ${reason},
          t.at + make_interval(days => ${SIGN_IN_REMOVAL_NOTICE_DAYS}::int), t.at
        FROM t
        RETURNING *`;
      // The notice is written in the same transaction: both commit, or neither.
      await tx.signInRemovalNotice.create({
        data: { requestId, provider, effectiveAt: row.effective_at!, status: 'PENDING', recipientCiphertext: encryptToken(email) },
      });
      return toAdmin(row, 'OPEN');
    });
  } catch (e) { throw asRetryable(e); }
}

/**
 * Stops an open request. `actor.kind` is `account` when the caller is the request's own account, `administrator` when a live
 * platform administrator. Anyone else, and an id that names nothing, get the same NOT_FOUND. The sign-in is never touched,
 * and the notice is left as it is. An already ended request is SIGN_IN_REMOVAL_NOT_OPEN.
 */
export async function stopSignInRemoval(
  db: PrismaClient, args: { requestId: string; callerUserId: string },
): Promise<SignInRemovalOwnView> {
  const { requestId, callerUserId } = args;
  try {
    return await db.$transaction(async (tx) => {
      const [req] = await tx.$queryRaw<EventRow[]>`
        SELECT * FROM sign_in_removal_events WHERE request_id = ${requestId} AND kind = 'requested'`;
      if (!req) throw requestNotFound();
      let actorKind: 'account' | 'administrator';
      if (req.account_user_id === callerUserId) {
        actorKind = 'account';
      } else {
        // The administrator's row first (FOR SHARE), then the account's, in the order the request takes them.
        try {
          await assertLivePlatformAdmin(tx, callerUserId);
        } catch (e) {
          // Only the refusal is "not found"; a database error is not an answer about the request.
          if (e instanceof GraphQLError && e.extensions?.code === 'FORBIDDEN') throw requestNotFound();
          throw e;
        }
        actorKind = 'administrator';
      }
      await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${req.account_user_id} FOR UPDATE`;
      if (await stateOf(tx, requestId) !== 'OPEN') throw refuse('SIGN_IN_REMOVAL_NOT_OPEN', 'This request is no longer open.');
      try {
        await tx.$executeRaw`
          INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, occurred_at)
          VALUES (${generateId()}, ${requestId}, 'stopped', ${req.account_user_id}, ${req.provider}, ${callerUserId}, ${actorKind},
            (clock_timestamp() AT TIME ZONE 'UTC'))`;
      } catch (e) {
        if (isUniqueViolation(e)) throw refuse('SIGN_IN_REMOVAL_NOT_OPEN', 'This request is no longer open.');
        throw e;
      }
      return toOwn(req, 'STOPPED');
    });
  } catch (e) { throw asRetryable(e); }
}

/** The caller's own open requests (provider and dates only). */
export async function readMySignInRemovals(db: PrismaClient, userId: string): Promise<SignInRemovalOwnView[]> {
  const rows = await db.$queryRaw<EventRow[]>`
    SELECT r.* FROM sign_in_removal_events r
    WHERE r.kind = 'requested' AND r.account_user_id = ${userId}
      AND NOT EXISTS (SELECT 1 FROM sign_in_removal_events t WHERE t.request_id = r.request_id AND t.kind <> 'requested')
    ORDER BY r.occurred_at, r.id`;
  return rows.map((r) => toOwn(r, 'OPEN'));
}

/**
 * Support's list of the open requests (#10154), oldest first by the time they were asked, the request id last so the order is
 * total. A platform administrator's call, judged here under the transaction (`assertLivePlatformAdmin`, FOR SHARE) as the stop does.
 * The notice's columns are named one by one: `recipient_ciphertext` (the address) is never selected. `window` comes from
 * `listPageArgs(args, scope, 'createdAt-asc-id-asc')`: its size is capped there, and a cursor that was not minted for this list is refused.
 */
export async function readOpenSignInRemovals(
  db: PrismaClient, args: { callerUserId: string; window: ListWindow },
): Promise<ListPage<SignInRemovalListItem>> {
  const { callerUserId, window } = args;
  const cursor = window.after;
  try { return await db.$transaction(async (tx) => {
    await assertLivePlatformAdmin(tx, callerUserId);
    const rows = await tx.$queryRaw<Array<EventRow & { notice_status: string | null; notice_sent_at: Date | null; past_date: boolean }>>`
      SELECT r.request_id, r.account_user_id, r.provider, r.actor_user_id, r.reason, r.effective_at, r.occurred_at,
             n.status::text AS notice_status, n.sent_at AS notice_sent_at,
             (r.effective_at <= (clock_timestamp() AT TIME ZONE 'UTC')) AS past_date
      FROM sign_in_removal_events r
      LEFT JOIN sign_in_removal_notices n ON n.request_id = r.request_id
      WHERE r.kind = 'requested'
        AND NOT EXISTS (SELECT 1 FROM sign_in_removal_events t WHERE t.request_id = r.request_id AND t.kind <> 'requested')
        AND (${cursor === null ? null : cursor.createdAt!}::timestamptz IS NULL
          OR (r.occurred_at, r.request_id) > ((${cursor === null ? null : cursor.createdAt!}::timestamptz AT TIME ZONE 'UTC'), ${cursor === null ? null : cursor.id}::text))
      ORDER BY r.occurred_at, r.request_id
      LIMIT ${window.take + 1}
      OFFSET ${cursor === null ? window.offset : 0}`;
    const [{ n: total }] = await tx.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM sign_in_removal_events r
      WHERE r.kind = 'requested'
        AND NOT EXISTS (SELECT 1 FROM sign_in_removal_events t WHERE t.request_id = r.request_id AND t.kind <> 'requested')`;
    const items = rows.map((r): SignInRemovalListItem => {
      const notice: SignInRemovalNoticeState = r.notice_status === 'PENDING' ? 'WAITING'
        : r.notice_status === 'SENT' ? (r.notice_sent_at ? 'SENT' : 'SENT_TIME_UNKNOWN') : 'NOT_DELIVERED';
      return { ...toAdmin(r, 'OPEN'), notice, noticeSentAt: r.notice_status === 'SENT' ? r.notice_sent_at : null, waitingPastDate: notice === 'WAITING' && r.past_date };
    });
    return listPage(items, window, Number(total), (i) => ({ id: i.id, createdAt: i.requestedAt.toISOString() }));
  }, { isolationLevel: 'RepeatableRead' }); } catch (e) { throw asRetryable(e); }
}

export type SignInRemovalDropCode =
  'SIGN_IN_GONE' | 'NO_OTHER_WAY_IN' | 'ACCOUNT_SUSPENDED' | 'ACCOUNT_GONE' | 'ACCOUNT_MERGED' | 'NOTICE_NOT_DELIVERED'
  | 'REQUESTER_NOT_ADMIN';

/** Requests ended per pass at most; the next pass takes the rest. */
export const SIGN_IN_REMOVAL_BATCH = 50;

interface DueRow {
  request_id: string; account_user_id: string; provider: LinkProvider; actor_user_id: string; notice_status: string | null;
}

/**
 * Judges one open request again at its effective time: why it is dropped, or null when the removal may take effect.
 * Xabat's gate, ruling (5): everything is judged again; (9): the other states of the account; the security design seat's F2:
 * only a notice that was SENT lets it take effect; Peter's ruling on BLIND F2: the administrator who asked is still one
 * (`requesterLive`, judged by `assertLivePlatformAdmin`). `anotherWayIn` is the predicate behind `mySignIns.canDisconnect`.
 */
function dropReason(
  user: (Parameters<typeof anotherWayIn>[0] & { deletedAt: Date | null; localSuspendedAt: Date | null; registrySuspendedAt: Date | null }) | null,
  merged: boolean, requesterLive: boolean, due: DueRow, connectedAfterRequest: boolean,
): SignInRemovalDropCode | null {
  if (!user || user.deletedAt) return 'ACCOUNT_GONE';
  if (merged) return 'ACCOUNT_MERGED';
  // Either suspension, whether or not the registry's blocks sign-in here: support does not act on a suspended account.
  if (user.localSuspendedAt || user.registrySuspendedAt) return 'ACCOUNT_SUSPENDED';
  if (!requesterLive) return 'REQUESTER_NOT_ADMIN';
  if (due.notice_status !== 'SENT') return 'NOTICE_NOT_DELIVERED';
  if (!connectedSignIns(user).includes(due.provider)) return 'SIGN_IN_GONE';
  // A request is for the sign-in connected when support made it (cor:aut:030:01, Victor's ruling on #10153): one of the same provider
  // connected later, another account or the same one again, is not the lost one, and is not removed.
  if (connectedAfterRequest) return 'SIGN_IN_GONE';
  if (!anotherWayIn(user, due.provider)) return 'NO_OTHER_WAY_IN';
  return null;
}

/**
 * The takes-effect step (slice B, Xabat's gate rulings 5-8): ends each open request whose effective time has passed by the
 * database clock, one request per transaction. It removes the named sign-in, or drops the request, and records which, as the
 * system: it runs as no one, so it cannot run as an impersonation.
 *
 * - Due: its effective time has passed, and, when its notice was SENT, seven days (the one constant) have passed since the
 *   notice was sent too (Peter's ruling on BLIND F1): a notice sent late moves the removal later, never earlier. A SENT notice
 *   with no send time (sent before `sent_at` existed) is not due. A notice that failed or could not be sent is due at the
 *   effective time, and dropped.
 * - Claim: the `requested` row, FOR UPDATE SKIP LOCKED, so two replicas never take the same request. A request whose notice
 *   is still being sent (PENDING), or is not yet due, is not claimed: it does not hold back the requests behind it.
 * - Then the administrator who asked, judged by `assertLivePlatformAdmin` on their row FOR SHARE, before the account: the order
 *   the request and the stop take them, so none of the three can deadlock on the two rows.
 * - Then the account, in the order the person's own sign-in changes take it (`lockedUser`: authority anchor, then the row
 *   FOR UPDATE). A stop takes the account row before it writes, so the state read after the lock is final: a request stopped
 *   meanwhile is left as it is.
 * - The terminal row's unique index (one per request) is the floor: whatever runs twice, the request ends once.
 *
 * Returns how many requests it ended (applied or dropped). A request that fails is logged by code and left for the next pass.
 */
export async function processDueSignInRemovals(
  db: PrismaClient, opts: { batchSize?: number } = {},
): Promise<number> {
  const batchSize = opts.batchSize ?? SIGN_IN_REMOVAL_BATCH;
  const failed: string[] = [];
  let ended = 0;
  for (let i = 0; i < batchSize; i++) {
    const claim: { id: string | null } = { id: null };
    try {
      const result = await db.$transaction(async (tx) => {
        const [due] = await tx.$queryRaw<DueRow[]>`
          SELECT r.request_id, r.account_user_id, r.provider, r.actor_user_id, n.status::text AS notice_status
          FROM sign_in_removal_events r
          LEFT JOIN sign_in_removal_notices n ON n.request_id = r.request_id
          WHERE r.kind = 'requested'
            AND r.effective_at <= (clock_timestamp() AT TIME ZONE 'UTC')
            AND (n.status IS NULL OR n.status <> 'PENDING')
            AND (n.status IS DISTINCT FROM 'SENT' OR n.sent_at
              <= (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(days => ${SIGN_IN_REMOVAL_NOTICE_DAYS}::int))
            AND NOT (r.request_id = ANY(${failed}::text[]))
            AND NOT EXISTS (SELECT 1 FROM sign_in_removal_events t WHERE t.request_id = r.request_id AND t.kind <> 'requested')
          ORDER BY r.effective_at, r.id
          LIMIT 1
          FOR UPDATE OF r SKIP LOCKED`;
        if (!due) return 'none' as const;
        claim.id = due.request_id;
        const requesterLive = await assertLivePlatformAdmin(tx, due.actor_user_id).then(() => true, (e: unknown) => {
          // Only the refusal means "no longer an administrator"; a database error fails the request for this pass.
          if (e instanceof GraphQLError && e.extensions?.code === 'FORBIDDEN') return false;
          throw e;
        });
        await lockAuthorityAnchors(tx, [{ kind: 'user', id: due.account_user_id }], 'exclusive');
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${due.account_user_id} FOR UPDATE`;
        if (await stateOf(tx, due.request_id) !== 'OPEN') return 'skipped' as const;
        const user = await tx.user.findUnique({ where: { id: due.account_user_id } });
        const merged = !!await tx.userMerge.findUnique({ where: { sourceUserId: due.account_user_id }, select: { sourceUserId: true } });
        // Judged in SQL on the stored values, after the account lock (a connect takes it, so the record read here is final): the record's
        // `added_at` later than the request's `occurred_at`. No record, or no `added_at`: there before records were kept, unchanged.
        const [{ later }] = await tx.$queryRaw<Array<{ later: boolean }>>`
          SELECT COALESCE(p.added_at > e.occurred_at, false) AS later
          FROM sign_in_removal_events e
          LEFT JOIN provider_sign_in_records p ON p.user_id = e.account_user_id AND p.provider = e.provider
          WHERE e.request_id = ${due.request_id} AND e.kind = 'requested'`;
        const drop = dropReason(user, merged, requesterLive, due, later);
        if (drop) {
          await tx.$executeRaw`
            INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, drop_code, occurred_at)
            VALUES (${generateId()}, ${due.request_id}, 'dropped', ${due.account_user_id}, ${due.provider}, NULL, 'system', ${drop},
              (clock_timestamp() AT TIME ZONE 'UTC'))`;
          return 'ended' as const;
        }
        // Only the named sign-in: the same columns the person's own disconnect clears, and its sign-in record.
        await tx.user.update({ where: { id: due.account_user_id }, data: clearedProviderColumns(due.provider) });
        await forgetSignIns(tx, due.account_user_id, [due.provider]);
        await tx.$executeRaw`
          INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, occurred_at)
          VALUES (${generateId()}, ${due.request_id}, 'applied', ${due.account_user_id}, ${due.provider}, NULL, 'system',
            (clock_timestamp() AT TIME ZONE 'UTC'))`;
        return 'ended' as const;
      });
      if (result === 'none') break;
      if (result === 'ended') ended++;
    } catch (e) {
      // Left for the next pass; this pass goes on without it. A request never claimed is a failure of the claim itself.
      const code = (e as { code?: unknown } | null)?.code;
      console.error('[sign-in-removal] request failed', { requestId: claim.id, code: typeof code === 'string' ? code : 'UNKNOWN' });
      if (claim.id === null) break;
      failed.push(claim.id);
    }
  }
  return ended;
}
