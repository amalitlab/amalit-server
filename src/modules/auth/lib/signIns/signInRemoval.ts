/**
 * amalit-server#9907, slice A (hrn:node:hadronmemory.com:specs:cor:aut:030:01, QATD/QATL): a platform administrator asks to
 * remove a provider sign-in a person lost, and it takes effect after a notice period unless the person, or an
 * administrator, stops it. Slice A is the request, the notice, the stop and the never-changed record. It removes nothing:
 * the job that takes effect is slice B (`processDueSignInRemovals` is inert and no job starts it).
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
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { notFoundError } from '../../../../shared/lib/refusals.js';
import { encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { isEmailSenderConfigured } from '../../auth/email.js';
import { assertLivePlatformAdmin } from './endAccess.js';
import { type LinkProvider } from './records.js';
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
 * What an administrator sees of an open request in the list to stop: what the stop door shows the account (provider, dates,
 * state) and the account's id. No reason, no administrator, no address.
 */
export interface SignInRemovalToStopView extends SignInRemovalOwnView { userId: string }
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
        // The open request's id, so the administrator can stop it: the same id the list to stop shows them (#9970).
        const [open] = await tx.$queryRaw<Array<{ request_id: string }>>`
          SELECT r.request_id FROM sign_in_removal_events r
          WHERE r.kind = 'requested' AND r.account_user_id = ${targetUserId} AND r.provider = ${provider}
            AND NOT EXISTS (SELECT 1 FROM sign_in_removal_events t WHERE t.request_id = r.request_id AND t.kind <> 'requested')
          ORDER BY r.occurred_at, r.id LIMIT 1`;
        throw new GraphQLError('A removal of this sign-in is already requested.', {
          extensions: { code: 'SIGN_IN_REMOVAL_ALREADY_OPEN', requestId: open?.request_id ?? null },
        });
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
        INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
        VALUES (${generateId()}, ${requestId}, 'requested', ${targetUserId}, ${provider}, ${actorUserId}, 'administrator', ${reason},
          (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(days => ${SIGN_IN_REMOVAL_NOTICE_DAYS}::int),
          (clock_timestamp() AT TIME ZONE 'UTC'))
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
 * The open requests a platform administrator may stop (amalit-server#9970): every open request, as the stop door lets any live
 * administrator stop any of them, in the door's own view plus the account's id. The role is judged on the administrator's row
 * under the transaction (`assertLivePlatformAdmin`), so a demoted or suspended administrator is FORBIDDEN. Reads only.
 */
export async function readOpenSignInRemovalsToStop(db: PrismaClient, actorUserId: string): Promise<SignInRemovalToStopView[]> {
  return db.$transaction(async (tx) => {
    await assertLivePlatformAdmin(tx, actorUserId);
    const rows = await tx.$queryRaw<EventRow[]>`
      SELECT r.* FROM sign_in_removal_events r
      WHERE r.kind = 'requested'
        AND NOT EXISTS (SELECT 1 FROM sign_in_removal_events t WHERE t.request_id = r.request_id AND t.kind <> 'requested')
      ORDER BY r.occurred_at, r.id`;
    return rows.map((r) => ({ ...toOwn(r, 'OPEN'), userId: r.account_user_id }));
  });
}

/**
 * The takes-effect step of slice B. In slice A it is inert: it reads nothing, writes nothing and removes no sign-in, and NO job
 * starts it (`authJobs` does not list it: a permanently off entry would break the list's own pin, authJobs6899), so no code that
 * removes a sign-in ships before slice B, which adds the job, the claim and the removal. A test pins both.
 */
export async function processDueSignInRemovals(_db: PrismaClient): Promise<number> {
  return 0;
}

