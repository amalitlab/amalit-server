/**
 * #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040, hrn:node:hadronmemory.com:specs:cor:sec:070:02, QJR = A, QLG = C):
 * a passkey confirmation for three acts, through the mechanism protected secret changes use (no second mechanism):
 *
 * - `API_KEY_MINT`: `createUserApiKey` (never the OAuth `/token` exchange, never `admin:mint-token`);
 * - `ACCOUNT_DELETE`: `deleteUser`, for oneself or by a platform admin;
 * - `OWNER_GRANT`: every act that gives someone an organization's OWNER role (`addOrgMember` and `updateOrgMember` with
 *   `role: OWNER`, `createUserInvitation` with `memberRole: OWNER`).
 *
 * The door judges everything it judges today, then calls {@link confirmActOrStage} in its own write transaction, just
 * before its first write. Without a completion in the context that stages a request and returns the coded refusal
 * PASSKEY_CONFIRMATION_REQUIRED with the request's id and ceremony link; the door returns it from the transaction (so the
 * staged row commits) and throws it after the commit ({@link deliverConfirmationRefusal}). The act happens only when the
 * requester completes the server-hosted page (`api/actConfirmationCeremony.ts`), which runs the same door again with a completion in the
 * context: the gate then consumes the request and its ceremony in the door's transaction, so the act and the consumption
 * commit together or not at all, after every gate of the door has been judged again.
 *
 * Refused with nothing staged: a caller that can never confirm (an impersonation, a run, a worker session, an App key: the
 * coded refusal PASSKEY_CONFIRMATION_UNAVAILABLE with `extensions.reason` of that kind, #7269), a person with no registered passkey (PASSKEY_REGISTRATION_REQUIRED; QLG = C), and a person whose every
 * live passkey is still in its first-passkey window (PASSKEY_COOLING_OFF, with `windowEndsAt`). With either passkey
 * switch off the gate is not there: the three acts behave as before this change (spec check item 8).
 *
 * amalit-server#9719 (Holger, 2026-12-31; hrn:node:hadronmemory.com:specs:cor:aut:020:03, the exception named in
 * hrn:node:hadronmemory.com:specs:cor:aut:040): the one exception to the no-passkey refusal is a person deleting their OWN
 * account ({@link isOwnAccountDeletion}). For them the gate answers null, as when it is off, and the deletion judges it again in
 * its own transaction ({@link confirmDeletionWithoutPasskey}). Every other act, and deleting another account, keeps it.
 */
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { getProjectBaseUrl } from '../../../../shared/lib/baseUrl.js';
import { notPersonShape, type PersonGateContext } from '../auth/personAsThemselves.js';
import { signingSurfacePolicy } from '../signing/surface.js';
import { passkeyRpId } from '../signing/config.js';
import type { VerifiedAssertion } from '../passkeys/ceremony.js';
import { decideCeremonyAssertion } from '../passkeys/ceremony.js';

/** The acts that need a passkey confirmation. CLOSED: the CHECK on `act_confirmation_requests.act` names the same three. */
export const CONFIRMED_ACTS = ['API_KEY_MINT', 'ACCOUNT_DELETE', 'OWNER_GRANT'] as const;
export type ConfirmedAct = (typeof CONFIRMED_ACTS)[number];

/** Engineering bounds (spec check item 10), not ruled: a short lifetime, and a small cap of one requester's open requests. */
export const ACT_CONFIRMATION_TTL_SECONDS = 900;
export const MAX_OPEN_ACT_CONFIRMATIONS_PER_REQUESTER = 5;
export const ACT_CONFIRMATION_PATH = '/confirmations';

/** The ceremony link: the server origin plus the id, no token. The one mint, for the refusal and the page alike. */
export function actConfirmationCeremonyUrl(id: string): string {
  return `${getProjectBaseUrl()}${ACT_CONFIRMATION_PATH}/${id}`;
}

/**
 * Both passkey switches on: the only deployments where the confirmation exists (spec check item 8). With either off there
 * is no ceremony page to complete one on, so the acts behave as before.
 */
export function actConfirmationEnabled(): boolean {
  return signingSurfacePolicy().registration;
}

const MESSAGE = 'This act needs your passkey confirmation on the server page.';
/** The one refusal of a door. A request exists only when `requestId` and `ceremonyUrl` are present. */
export function confirmationRequired(extra: { requestId: string; ceremonyUrl: string } | Record<string, never> = {}): GraphQLError {
  return new GraphQLError(MESSAGE, { extensions: { code: 'PASSKEY_CONFIRMATION_REQUIRED', ...extra } });
}
/** The kinds of caller that can never confirm, in the order they are judged (#7269, QRC = A). CLOSED: clients branch on it. */
export const CONFIRMATION_UNAVAILABLE_REASONS = ['IMPERSONATION', 'RUN', 'WORKER_SESSION', 'APP_KEY'] as const;
export type ConfirmationUnavailableReason = (typeof CONFIRMATION_UNAVAILABLE_REASONS)[number];
/**
 * #7269: a caller that can never confirm (no ceremony can be run as it) is refused with the kind of caller it is, which it
 * already knows. The message is fixed and names no reason; nothing is staged.
 */
export function confirmationUnavailable(reason: ConfirmationUnavailableReason): GraphQLError {
  return new GraphQLError('This act needs your passkey confirmation, which this kind of caller cannot give.', {
    extensions: { code: 'PASSKEY_CONFIRMATION_UNAVAILABLE', reason },
  });
}
/**
 * QLG = C: a person with no registered passkey is refused and must register one first. Nothing is staged. Not for a
 * person deleting their own account (#9719, {@link isOwnAccountDeletion}).
 */
export function passkeyRegistrationRequired(): GraphQLError {
  return new GraphQLError('Register a passkey first: this act needs your passkey confirmation.', {
    extensions: { code: 'PASSKEY_REGISTRATION_REQUIRED' },
  });
}

/**
 * Set ONLY by the completion (`api/actConfirmationCeremony.ts`), on a context it builds for the requester. The GraphQL and MCP context builders
 * never set it, so no request reaches a door with one.
 */
export interface ActConfirmationCompletion {
  requestId: string;
  ceremonyId: string;
  browserNonceHash: string;
  verified: VerifiedAssertion;
}
export interface ConfirmationContext extends PersonGateContext {
  actConfirmation?: ActConfirmationCompletion;
  appId?: string;
  appKeyId?: string;
  apiKeyId?: string;
  signInId?: string;
}

/**
 * The credential a request was staged under, kept in its terms: the completion restores it on the requester's context, so
 * the door's live-credential checks judge it again (a revoked key or an ended sign-in refuses the completion) and a minted
 * key keeps the lineage it would have had in the call.
 */
export interface StagingCredential { apiKeyId: string | null; signInId: string | null }
export function stagingCredential(ctx: ConfirmationContext): StagingCredential {
  return { apiKeyId: ctx.apiKeyId ?? null, signInId: ctx.signInId ?? null };
}

export interface ActConfirmationRequestRow {
  id: string; act: ConfirmedAct; requester_id: string; terms: Prisma.JsonValue; state: string;
  created_at: Date; expires_at: Date; ended_at: Date | null;
}

/** The completion's typed refusals; the page maps them to its own text. */
export function confirmationEnded(code: 'ACT_CONFIRMATION_EXPIRED' | 'ACT_CONFIRMATION_STALE'): GraphQLError {
  return new GraphQLError('This confirmation is no longer available.', { extensions: { code } });
}
/** Carries when the window ends, so the page can say when the person may approve (the requester's own passkey). */
export function passkeyCoolingOff(windowEndsAt: Date): GraphQLError {
  return new GraphQLError('This passkey is still in its cooling-off period.', { extensions: { code: 'PASSKEY_COOLING_OFF', windowEndsAt: windowEndsAt.toISOString() } });
}
/** The completion's uniform refusal: wrong person, wrong browser, a consumed request, a ceremony that does not match. */
export class ActConfirmationRefused extends Error { constructor() { super('Confirmation refused.'); } }

/**
 * The gate every door calls in its write transaction, after its own gates and just before its first write.
 * - Off (either switch): null, the door goes on as before.
 * - A completion in the context: consumes it for exactly this act and these terms, or throws; null, the door goes on.
 * - Otherwise: refuses a caller that can never confirm (UNAVAILABLE with its reason, no request; a caller with no user id keeps
 *   REQUIRED with none), a person with no live passkey (no
 *   request), or stages a request and RETURNS the refusal for the door to deliver after its commit.
 * - #9719: a person with no live passkey deleting their own account is the one exception: null, nothing staged.
 */
export async function confirmActOrStage(
  tx: Prisma.TransactionClient,
  ctx: ConfirmationContext,
  act: ConfirmedAct,
  doorTerms: Prisma.InputJsonObject,
): Promise<GraphQLError | null> {
  if (!actConfirmationEnabled()) return null;
  const terms: Prisma.InputJsonObject = { ...doorTerms, credential: { ...stagingCredential(ctx) } };
  if (ctx.actConfirmation) {
    await consumeConfirmation(tx, ctx, act, terms, ctx.actConfirmation);
    return null;
  }
  // #7269: the kind of caller that can never confirm, one reason, in the closed set's order. A run of an App carries the
  // App too, so the App is judged after the person shapes. A caller with no userId and none of the four keeps today's refusal.
  const shape = await notPersonShape({ ...ctx, db: tx } as unknown as PersonGateContext);
  if (shape) throw confirmationUnavailable(shape);
  if (ctx.appKeyId || ctx.appId) throw confirmationUnavailable('APP_KEY');
  // Past the person shapes, a caller with no user id is the one that keeps today's refusal: REQUIRED, with no request.
  const requester = ctx.userId;
  if (!requester) throw confirmationRequired();
  // A live passkey is usable unless its first-passkey window is still open: the completion's own test, on the same
  // clock. With none usable, refuse here with nothing staged and say when the earliest window ends (#7225 BLIND P2-1).
  const [{ n, usable, ends }] = await tx.$queryRaw<Array<{ n: bigint; usable: bigint; ends: Date | null }>>`
    SELECT count(*) AS n,
      count(*) FILTER (WHERE NOT (window_outcome IS NULL AND window_ends_at IS NOT NULL AND window_ends_at > hadron_signing_now())) AS usable,
      min(window_ends_at) FILTER (WHERE window_outcome IS NULL AND window_ends_at > hadron_signing_now()) AS ends
    FROM passkey_credentials
    WHERE owner_id = ${requester} AND revoked_at IS NULL AND enrollment_rp_id = ${passkeyRpId()}`;
  if (Number(n) === 0) {
    if (isOwnAccountDeletion(act, requester, doorTerms)) return null;
    throw passkeyRegistrationRequired();
  }
  if (Number(usable) === 0 && ends) throw passkeyCoolingOff(ends);
  // The requester's own cap, counted under a per-requester lock so two stagings cannot both pass it. The lock is the
  // last the door takes (it follows every anchor and row lock of the door), and nothing else takes it.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('hadron:act-confirmation'), hashtext(${requester}))`;
  const [{ open }] = await tx.$queryRaw<Array<{ open: bigint }>>`SELECT count(*) AS open FROM act_confirmation_requests
    WHERE requester_id = ${requester} AND state = 'open' AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')`;
  if (Number(open) >= MAX_OPEN_ACT_CONFIRMATIONS_PER_REQUESTER) {
    throw new GraphQLError('Too many open confirmations. Complete one, or wait for one to expire.', {
      extensions: { code: 'ACT_CONFIRMATION_LIMIT' },
    });
  }
  const id = randomBytes(16).toString('hex');
  await tx.$executeRaw`INSERT INTO act_confirmation_requests (id, act, requester_id, terms, expires_at)
    VALUES (${id}, ${act}, ${requester}, ${JSON.stringify(terms)}::jsonb,
      (clock_timestamp() AT TIME ZONE 'UTC') + ${ACT_CONFIRMATION_TTL_SECONDS} * interval '1 second')`;
  return confirmationRequired({ requestId: id, ceremonyUrl: actConfirmationCeremonyUrl(id) });
}

/**
 * #9719 (Holger, 2026-12-31: "If an account has no passkey, the owner must be able to delete it without having to create
 * a passkey"; hrn:node:hadronmemory.com:specs:cor:aut:020:03): the whole exception to the no-passkey refusal. Only
 * ACCOUNT_DELETE, and only when the door's terms name the requester as the account deleted. Another act whose terms happen
 * to name the requester, and an administrator deleting another account, are refused as before.
 *
 * amalit-server#9748 (B-F2, renamed from `noPasskeyNeeded`): what it trusts. `doorTerms.targetUserId` is written by the
 * door, not by the caller, and this function trusts it: the trust is stated here, not enforced. Nothing checks it against
 * the account the door goes on to delete, so the exception holds only while every caller that passes ACCOUNT_DELETE puts
 * there the id of the account it deletes (#9788, #9754 BLIND F4). Today one door does: `deleteUser`
 * (resolvers.mutation.org.ts) builds `{ door: 'deleteUser', targetUserId, reason }` once, from the target it resolved, and
 * three calls pass ACCOUNT_DELETE with it. Two can reach this function: the call's own staging (`stage`) and the
 * deletion's judgment again (`confirmDeletionWithoutPasskey` below, which the door hands the same terms). The third, the
 * completion's consume, never does: a completion consumes and returns before the passkey count above. A new caller of
 * ACCOUNT_DELETE must keep that, and run `confirmDeletionWithoutPasskey` in its deletion transaction when this answers null.
 */
function isOwnAccountDeletion(act: ConfirmedAct, requester: string, doorTerms: Prisma.InputJsonObject): boolean {
  return act === 'ACCOUNT_DELETE' && doorTerms.targetUserId === requester;
}

/** #9719: a live passkey for this server found inside the deletion transaction; the door asks for it instead (staged). */
export class PasskeyNowRequired extends Error {
  constructor() { super('A passkey for this account exists now; the deletion needs its confirmation.'); }
}

/**
 * amalit-server#9748 (B-F6): the deletion gave way to a passkey it found (PasskeyNowRequired), and when the door went to
 * ask for that passkey there was none live any more (revoked again in between). Nothing was deleted and nothing staged;
 * the account's passkeys changed during the call, so the same call, sent again, is judged afresh. Retryable: before
 * #9748 this answered INTERNAL_SERVER_ERROR.
 *
 * amalit-server#9833: the same answer, meaning unchanged, when a call that names ANOTHER account finds the gate's null
 * explained by the switches, read again by the door and now off. A null with the switches still on stays
 * INTERNAL_SERVER_ERROR.
 *
 * amalit-server#9854: the one text fits both paths. On the own-account path a passkey was revoked or the switches were turned
 * off; on the other-account path only the switches were, and the administrator's passkeys did not change, so the text does not
 * say "your passkeys". The code is what clients branch on; the text is not.
 */
export function passkeyStateChanged(): GraphQLError {
  return new GraphQLError('The passkey state changed while this was being done; nothing was changed. Send the same request again.', {
    extensions: { code: 'PASSKEY_STATE_CHANGED' },
  });
}

/**
 * #9719: the deletion's own judgment of the exception, run as `deleteUserAccount`'s confirm hook: inside the deletion
 * transaction, after its locks (the person's user anchor, exclusive, and their user row) and before its first erasing write.
 *
 * 1. The gate again, on the transaction: everything it judges is judged again, and a passkey the transaction sees makes it
 *    stage (or refuse a passkey still cooling off), which throws PasskeyNowRequired (the staged row rolls back with the rest).
 * 2. The live passkeys counted again on a FRESH connection. The deletion is SERIALIZABLE and its snapshot is taken before it
 *    waits for its anchors, so a passkey whose registration committed while it waited is not in that snapshot. Registration
 *    takes the same user anchor exclusively (`finishRegistration`), so once the deletion holds it the fresh read sees every
 *    passkey there will be until the deletion commits (the precedent: `assertUserGrantSnapshotFresh`, deleteUser.ts).
 *    amalit-server#9748 (B-F4), documented rather than re-pinned here: this rests on two facts, each held by a test.
 *    `finishRegistration` (passkeys/registration.ts) takes the user anchor exclusively before its INSERT, pinned by
 *    registration1631.test.ts, "finish waits on the user authority anchor, and refuses once a passkey committed meanwhile":
 *    with that lock dropped, the finish no longer waits and that test is red. And it is the only write that creates a
 *    passkey_credentials row outside the tests (a raw INSERT or COPY, or a Prisma create, createMany, createManyAndReturn
 *    or upsert), pinned by deleteUserNoPasskeyFollowups9748.test.ts.
 *
 * The door catches PasskeyNowRequired and stages the confirmation in a transaction of its own, so the person is asked for
 * the passkey they now have; nothing was deleted.
 */
export async function confirmDeletionWithoutPasskey(
  tx: Prisma.TransactionClient,
  db: PrismaClient,
  ctx: ConfirmationContext,
  doorTerms: Prisma.InputJsonObject,
): Promise<void> {
  if (await confirmActOrStage(tx, ctx, 'ACCOUNT_DELETE', doorTerms)) throw new PasskeyNowRequired();
  if (!actConfirmationEnabled()) return;
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM passkey_credentials
    WHERE owner_id = ${ctx.userId ?? null} AND revoked_at IS NULL AND enrollment_rp_id = ${passkeyRpId()}`;
  if (Number(n) > 0) throw new PasskeyNowRequired();
}

/**
 * The completion's half of the gate, in the door's transaction: the request row, then the credential, are the LAST locks
 * the act takes, and everything is judged after them on the database clock. Throws on any miss, so the door's
 * transaction rolls back with nothing changed and the ceremony unconsumed.
 */
async function consumeConfirmation(
  tx: Prisma.TransactionClient,
  ctx: ConfirmationContext,
  act: ConfirmedAct,
  terms: Prisma.InputJsonObject,
  c: ActConfirmationCompletion,
): Promise<void> {
  // The credential the request was staged under must still be live (a key revoked, or a sign-in ended, since staging
  // ends what descends from it). Read before the request lock, so the request and the passkey stay the last locks.
  const staged = stagingCredential(ctx);
  if (staged.apiKeyId) {
    const keys = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM user_api_keys
      WHERE id = ${staged.apiKeyId} AND user_id = ${ctx.userId ?? null} AND revoked_at IS NULL FOR SHARE`;
    if (keys.length !== 1) throw new ActConfirmationRefused();
  }
  if (staged.signInId) {
    const roots = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sign_ins
      WHERE id = ${staged.signInId} AND user_id = ${ctx.userId ?? null} AND ended_at IS NULL FOR SHARE`;
    if (roots.length !== 1) throw new ActConfirmationRefused();
  }
  const [r] = await tx.$queryRaw<ActConfirmationRequestRow[]>`SELECT * FROM act_confirmation_requests WHERE id = ${c.requestId} FOR UPDATE`;
  if (!r || r.requester_id !== ctx.userId || r.requester_id !== c.verified.ownerId || r.act !== act) throw new ActConfirmationRefused();
  // Lock the credential before the decision clock, so a wait cannot preserve an ended cooling-off or request judgment.
  const [cred] = await tx.$queryRaw<Array<{ window_ends_at: Date | null; window_outcome: string | null }>>`
    SELECT window_ends_at, window_outcome FROM passkey_credentials WHERE id = ${c.verified.passkeyId} FOR UPDATE`;
  const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`;
  if (r.state !== 'open') throw new ActConfirmationRefused();
  if (r.expires_at <= now) throw confirmationEnded('ACT_CONFIRMATION_EXPIRED');
  // The door computed its terms again from the request's own: a door that now judges them differently (a role, a target,
  // a parent key that changed) makes the request stale rather than doing an act the person did not see.
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(terms)), r.terms)) throw confirmationEnded('ACT_CONFIRMATION_STALE');
  if (!cred) throw new ActConfirmationRefused();
  if (cred.window_outcome === null && cred.window_ends_at !== null && cred.window_ends_at > now) throw passkeyCoolingOff(cred.window_ends_at);
  const decided = await decideCeremonyAssertion(tx, { ceremonyId: c.ceremonyId, browserNonceHash: c.browserNonceHash, purpose: 'ACT_CONFIRM', verified: c.verified });
  if (!decided || decided.ownerId !== r.requester_id) throw new ActConfirmationRefused();
  const moved = await tx.$executeRaw`UPDATE act_confirmation_requests SET state = 'completed', ended_at = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE id = ${r.id} AND state = 'open'`;
  if (moved !== 1) throw new ActConfirmationRefused();
}

/** Commit a staged refusal, then deliver it. Throwing inside the transaction would erase the request. */
export function deliverConfirmationRefusal<T>(result: T | GraphQLError): T {
  if (result instanceof GraphQLError) throw result;
  return result;
}
