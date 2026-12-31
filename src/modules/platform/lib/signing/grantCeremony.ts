import { requireProtectedSecretHolder } from '../secrets/protection.js';
import { lockSecretRow } from '../secrets/appSecrets.js';
/**
 * #3649 slice C (hrn:node:hadronmemory.com:specs:cor:acl:140:07, :04, :03; ruling 0257) — the grant signing ceremony's
 * logic, below the HTTP routes (`src/modules/platform/api/grantSigningCeremonyRoutes.ts`). It mirrors node signing's
 * (`signingCeremony.ts`) with its own purposes, its own proof prefix and its own cookie path, so neither ceremony ever
 * stands in for the other.
 *
 *  1. PROOF (`GRANT_SIGN_PROOF`). `openGrantProofCeremony` mints a ceremony for this browser whose challenge is bound to
 *     the request id AND the ceremony id. The assertion over it (`proveForGrantSigning`) names the viewer: the
 *     credential's OWNER. Nothing about the grant leaves the server unless that person may ISSUE it (cor:acl:140:04: the
 *     action's issuer gate); anyone else, and an unknown id, gets the one `CeremonyRefused`.
 *  2. SIGN (`GRANT_SIGN`). A proven issuer who can read every node the summary names gets ONE signing ceremony, bound to
 *     them and to this request by its challenge: SHA-256 of the grant signature payload (cor:acl:140:09).
 *     `completeGrantSigning` judges everything under its locks and then, in ONE transaction, spends the ceremony,
 *     verifies the assertion, records the signature, completes the request and ACTIVATES the grant (the signer becomes
 *     the issuer). Every refusal rolls the whole transaction back, so nothing is half-written; #8365: one that judged the
 *     ceremony then spends it in its own write (`spendJudgedCeremony`), so the refused assertion never completes later.
 *
 * LOCK ORDER at completion (the refold's C row): the authority anchors (App, its org, its owner, the signer; shared), the
 * App and org rows (`withAuthorizedTx`), then the GRANT_SIGN ceremony, the signer's App and org memberships (FOR SHARE,
 * `lockAppManagerMemberships`, #8365), the grant (FOR UPDATE, `lockGrantForSigning`), the request, the signer's credential. The decision is taken on ONE database clock
 * read after the last lock. Every other writer that ends a request (revocation, a holder's departure, withdrawal) takes
 * the grant row before the request, so the two orders cannot cycle.
 */
import { composeAppSecretUrnV2, parseUrnV2 } from '../../../../shared/lib/urn.js';
import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { isMemoryReadableCached } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { withAuthorizedTx } from '../../../auth/api/graphql/schema/authorizedTx.js';
import { lockAuthorityAnchors, type AuthorityAnchor } from '../../../auth/lib/auth/authorityAnchors.js';
import { consumeCeremony, decideCeremonyAssertion, verifyCeremonyAssertion } from '../../../auth/lib/passkeys/ceremony.js';
import { registeredDefinition } from '../grants/actions.js';
import { GraphQLError } from 'graphql';
import * as issuers from '../grants/issuers.js';
import { issuerRuleOrgs, lockIssuerRuleRows, readsSecret, sameIssuerInputs } from './issuerRuleRows.js';
import { GrantSummaryError, renderGrantSummary } from '../grants/summary.js';
import { GrantTermsError, grantTermsFromRow, grantTermsHashForPayload } from '../grants/terms.js';
import { emitEntityUrnV2, safeNodeUrnV2 } from '../../../../shared/lib/urnEmit.js';
import { composeWorkerUrnV2 } from '../../../../shared/lib/urn.js';
import type { AssertionParts } from '../../../auth/lib/signing/verify.js';
import { verifySigningAssertion } from '../../../auth/lib/signing/verify.js';
import { grantPayloadHasAttempt, grantSignaturePayloadBytes } from './grantPayload.js';
import { signatureChallenge } from '../../../auth/lib/signing/challenge.js';
import { generateId } from '../../../../shared/lib/id.js';
import { passkeyRpId, signingCeremonyOrigins, SigningNotConfiguredError } from '../../../auth/lib/signing/config.js';
import { effectiveRequestState } from '../../../core/lib/signing/requests.js';
import { GrantSigningRefusal } from './grantRequests.js';
import { personTakesPartInApp } from '../grants/personHolder.js';
import { autoDeleteLimitRefusal } from '../secrets/autoDelete.js';
import * as grantLocks from './grantActivationLocks.js';
import { CeremonyRefused } from '../../../auth/lib/signing/signingCeremony.js';
import { recordGrantRefusalObservation, type GrantRefusalObservation } from './grantRefusalObservation.js';
import { lockAppManagerMemberships } from '../auth/appManagement.js';

export { CeremonyRefused };

export const GRANT_SIGN_PROOF_TTL_SECONDS = 300;
/** Long enough to read the terms before signing; the ceremony is single-use and bound, so a longer window adds no replay. */
export const GRANT_SIGN_TTL_SECONDS = 600;

export const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest();
export const sha256Hex = (b: Uint8Array | string) => sha256(b).toString('hex');

/** The proof challenge: its own prefix (never node signing's), bound to the request AND the ceremony id. */
export function grantProofChallenge(requestId: string, ceremonyId: string): Buffer {
  return sha256(`hadron-grant-signing-proof\nrequest ${requestId}\nceremony ${ceremonyId}\n`);
}

export interface RequestPins { id: string; grantId: string; version: number; termsHash: string; payloadVersion: string }

/**
 * The bytes one attempt signs. #8365 item 2 (cor:acl:140:09 v2): a v2 request's payload carries `attempt <the GRANT_SIGN
 * ceremony's id>`, so every ceremony of one request signs its own bytes; a v1 request's (mid-flight) carries none.
 */
function grantAttemptPayload(r: RequestPins, ceremonyId: string): Buffer {
  return grantSignaturePayloadBytes(r.payloadVersion, {
    grantId: r.grantId, recordVersion: r.version, termsHash: r.termsHash, requestId: r.id,
    ...(grantPayloadHasAttempt(r.payloadVersion) ? { attempt: ceremonyId } : {}),
  });
}

/** The signing challenge of one attempt: SHA-256 of its payload. Throws for a pin the payload cannot hold. */
function grantSigningChallenge(r: RequestPins, ceremonyId: string): Buffer {
  return signatureChallenge(grantAttemptPayload(r, ceremonyId));
}

/**
 * #8365 item 2 (QAAP = B): a completion refusal that judged the ceremony spends it, in its own transaction after the completion's has
 * rolled back, so the refused assertion (which names this ceremony) can never complete the request later; the signer proves again and
 * signs a new attempt on the same open request. A refusal before the ceremony is judged (another browser, another request, an expired
 * or spent ceremony) spends nothing. Also the selection completion's (`grantSelectionCeremony.ts`).
 */
export async function spendJudgedCeremony(db: PrismaClient, c: { id: string; browserNonceHash: string; purpose: 'GRANT_SIGN' | 'GRANT_SELECTION_SIGN' }): Promise<void> {
  // #9224 BLIND P2-1: the caller rethrows the typed refusal it caught, so this never throws in its place. A failed spend leaves the
  // ceremony live until its short expiry (the rule before #8365), and says so in the log.
  try {
    await judgedSpend.write(db, c);
  } catch {
    console.warn('grant.signing.judged_ceremony_spend_failed');
  }
}

/** The spend's one write, bounded like the other writes after a refusal. An object so a test can make it fail. */
export const judgedSpend = {
  write: (db: PrismaClient, c: { id: string; browserNonceHash: string; purpose: 'GRANT_SIGN' | 'GRANT_SELECTION_SIGN' }) =>
    db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '750ms'`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '1000ms'`;
      await consumeCeremony(tx, c);
    }, { maxWait: 1000, timeout: 1500 }),
};

/** Open a proof ceremony for the browser. Reads nothing about the request: the same answer for every id. */
export async function openGrantProofCeremony(
  db: PrismaClient,
  input: { requestId: string; browserNonceHash: string },
): Promise<{ ceremonyId: string; challenge: string }> {
  const ceremonyId = randomBytes(32).toString('base64url');
  const challenge = grantProofChallenge(input.requestId, ceremonyId);
  await db.$executeRaw`INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at)
    VALUES (${ceremonyId}, 'GRANT_SIGN_PROOF', ${input.browserNonceHash}, ${sha256Hex(challenge)},
            (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${GRANT_SIGN_PROOF_TTL_SECONDS}))`;
  return { ceremonyId, challenge: challenge.toString('base64url') };
}

export interface CredentialRow {
  id: string; owner_id: string; credential_id: Buffer; public_key: Buffer; counter: bigint;
  revoked_at: Date | null; enrollment_rp_id: string;
}

export async function loadCredential(db: PrismaClient, credentialId: Buffer): Promise<CredentialRow | null> {
  const [row] = await db.$queryRaw<CredentialRow[]>`SELECT id, owner_id, credential_id, public_key, counter, revoked_at, enrollment_rp_id
    FROM passkey_credentials WHERE credential_id = ${credentialId}`;
  return row ?? null;
}

/** A person's context for the shared gates, on the transaction's own client. */
export async function personContext(tx: Prisma.TransactionClient, userId: string): Promise<Context | null> {
  const user = await tx.user.findFirst({ where: { id: userId, deletedAt: null }, select: { id: true, roles: true } });
  return user ? ({ db: tx, userId: user.id, roles: user.roles } as unknown as Context) : null;
}

/**
 * Whether `ctx` may issue a grant for `action` in `appId` (cor:acl:140:04). Every refusal the issuer gates raise is a
 * GraphQLError, and any of them is "no". Anything else (a database failure) is not an answer about eligibility and propagates
 * (Gloria P3-2, #3805): it must not read as SIGNER_NOT_ELIGIBLE.
 */
export async function mayIssue(ctx: ContextBase, action: string, appId: string, grantId: string): Promise<boolean> {
  try {
    // #3998: an issuer rule may depend on what the grant names (one secret), so the gate reads the stored values.
    const grant = await ctx.db.grant.findUnique({ where: { id: grantId }, select: { values: true } });
    await issuers.requireActionIssuer(ctx, action, appId, grant?.values);
    return true;
  } catch (e) {
    if (e instanceof GraphQLError) return false;
    throw e;
  }
}

/**
 * hadron-internal#121 (cor:acl:140:05; QGW): a worker session asks for a grant for itself or its role agent only, so a secret.reveal
 * grant a worker asked for a person is never signed, whenever the row was made. Asked at every signing door (the one-grant proof
 * and completion, the selection proof and completion); a manager clears such a row with revokeGrant. A grant a person who manages
 * the App asked for is not touched.
 *
 * See {@link grantNotSignable}.
 */
export function workerAskedForPerson(g: Pick<GrantRow, 'requested_by_worker_id' | 'user_id' | 'action'>): boolean {
  return g.requested_by_worker_id !== null && g.user_id !== null && g.action === 'secret.reveal';
}

/**
 * hadron-internal#248 (cor:acl:140:05): a `secret.reveal` grant held by a person who does not take part in the grant's App.
 * Judged by the one predicate `issueSecretReadClient` uses, at the same four signing doors as {@link workerAskedForPerson}; a pending row
 * is judged again here and nothing about it is changed. A signed row is not read here.
 */
export async function personHolderOutsideApp(tx: Prisma.TransactionClient, g: GrantRow): Promise<boolean> {
  return g.action === 'secret.reveal' && g.user_id !== null && !(await personTakesPartInApp(tx, g.user_id, g.app_id));
}

/**
 * A grant no one may sign: a worker session asked for it for a person (#121), or its person holder does not take part in the App (#248).
 * A manager clears it with revokeGrant.
 *
 * Coupling (#8848): this is the one guard the four signing doors share (the one-grant proof and completion, the selection proof and
 * completion), and it refuses by what the grant IS (`secret.reveal`, held by a person). A future action that may be held by a person
 * must be added to {@link workerAskedForPerson} / {@link personHolderOutsideApp} here, or it is signable at every door without the check.
 */
export async function grantNotSignable(tx: Prisma.TransactionClient, g: GrantRow): Promise<boolean> {
  return workerAskedForPerson(g) || (await personHolderOutsideApp(tx, g));
}

/**
 * hadron-internal#247: the one sentence a signing view carries when the viewer, who may issue the grant, cannot sign it, and the way out
 * (cor:acl:140:05: `revokeGrant` ends a grant at once, for whoever manages the App; a decline needs the signing ceremony, which is
 * minted only for a grant that can be signed). It names no node, holder or term, so it adds nothing to what the view already shows.
 */
export const UNSIGNABLE_REASON = {
  WORKER_ASKED: 'A worker session asked for this grant for a person, and such a grant is never signed; someone who manages the App can clear it with revokeGrant.',
  HOLDER_NOT_IN_APP: 'The person this grant is held by does not take part in the App, and such a grant is never signed; someone who manages the App can clear it with revokeGrant.',
  UNREADABLE: 'You cannot sign this grant: you cannot read everything it refers to, or its text cannot be written from its values; someone who can may sign it, or someone who manages the App can clear it with revokeGrant.',
} as const;

/** How a signing request ends (the states of `effectiveRequestState`, upper-cased, and the grant moving on under it). */
export type EndedState = 'COMPLETED' | 'DECLINED' | 'EXPIRED' | 'STALE' | 'WITHDRAWN';

/**
 * Why a request that has ended cannot be signed. None says a new request will work: it will only while the grant itself is still
 * pending, so each says that, and none advises revokeGrant (an ended grant needs no clearing).
 */
export const ENDED_REASON: Record<EndedState, string> = {
  COMPLETED: 'This grant was already signed through this request, so there is nothing more to sign.',
  DECLINED: 'This request was declined, so it can no longer be signed; if the grant is still pending, a new signature request can be asked.',
  EXPIRED: 'This request or the grant itself has expired, so it can no longer be signed through it; if the grant is still pending, a new signature request can be asked.',
  STALE: 'The grant changed, ended or was revoked after this was requested, so it can no longer be signed through this request; if it is still pending, a new signature request can be asked.',
  WITHDRAWN: 'The person who asked withdrew this request, so it can no longer be signed; if the grant is still pending, a new signature request can be asked.',
};

/** The answer for a request that ended: its state and the sentence that goes with it. */
export const endedAnswer = (state: string) => ({ outcome: 'ended' as const, state, unsignableReason: ENDED_REASON[state as EndedState] ?? null });


/**
 * The reason a grant that is still open for signing cannot be signed by this viewer, or null when it can. `holderOutsideApp` is the
 * answer of {@link personHolderOutsideApp} (hadron-internal#248), read by the caller, which has the transaction.
 */
export function unsignableReasonOf(g: Pick<GrantRow, 'requested_by_worker_id' | 'user_id' | 'action'>, summary: string | null, holderOutsideApp = false): string | null {
  if (workerAskedForPerson(g)) return UNSIGNABLE_REASON.WORKER_ASKED;
  if (holderOutsideApp) return UNSIGNABLE_REASON.HOLDER_NOT_IN_APP;
  return summary === null ? UNSIGNABLE_REASON.UNREADABLE : null;
}

export interface GrantRow {
  id: string; app_id: string; user_id: string | null; agent_id: string | null; worker_id: string | null; grantee_app_id: string | null;
  action: string; action_values: unknown; starts_at: Date | null; expires_at: Date | null; max_uses: number | null; reason: string;
  version: number; activated_at: Date | null; revoked_at: Date | null; holder_departed_at: Date | null; secret_deleted_at: Date | null;
  requested_by_user_id: string | null; requested_by_worker_id: string | null; requested_by_run_id: string | null;
  requested_by_agent_id: string | null;
}

export async function readGrant(tx: Prisma.TransactionClient, grantId: string, appId: string): Promise<GrantRow | null> {
  const [row] = await tx.$queryRaw<GrantRow[]>`
    SELECT id, app_id, user_id, agent_id, worker_id, grantee_app_id, action, action_values, starts_at, expires_at, max_uses, reason,
           version, activated_at, revoked_at, holder_departed_at, secret_deleted_at, requested_by_user_id, requested_by_worker_id, requested_by_run_id,
           requested_by_agent_id
      FROM grants WHERE id = ${grantId} AND app_id = ${appId}`;
  return row ?? null;
}

function termsHashOf(g: GrantRow, payloadVersion: string): string | null {
  try {
    return grantTermsHashForPayload(grantTermsFromRow({
      appId: g.app_id, userId: g.user_id, agentId: g.agent_id, workerId: g.worker_id, granteeAppId: g.grantee_app_id,
      action: g.action, values: g.action_values, startsAt: g.starts_at, expiresAt: g.expires_at, maxUses: g.max_uses, reason: g.reason,
    }), payloadVersion);
  } catch (e) {
    if (e instanceof GrantTermsError) return null;
    throw e;
  }
}

/**
 * Why a grant can no longer be signed through this request, or null while it still can. Expiry is judged on the caller's
 * ONE clock read (`now`, taken after the completion's last lock), never on a clock sampled earlier: a lock wait that crosses
 * the deadline must read EXPIRED here, not reach the activation guard and fail as a raw refusal (Anne P2, #3805).
 */
export function grantEnded(g: GrantRow, req: RequestPins, now: Date): 'STALE' | 'EXPIRED' | null {
  if (g.activated_at || g.revoked_at || g.holder_departed_at || g.secret_deleted_at) return 'STALE';
  // A grant past its expiry can never be signed (ruling 0255 item 16).
  if (g.expires_at !== null && g.expires_at.getTime() <= now.getTime()) return 'EXPIRED';
  if (g.version !== req.version || termsHashOf(g, req.payloadVersion) !== req.termsHash) return 'STALE';
  return null;
}

export const holderOf = (g: GrantRow): { kind: 'user' | 'agent' | 'worker' | 'app'; id: string } =>
  g.user_id ? { kind: 'user', id: g.user_id }
    : g.agent_id ? { kind: 'agent', id: g.agent_id }
      : g.worker_id ? { kind: 'worker', id: g.worker_id }
        : { kind: 'app', id: g.grantee_app_id as string };

export interface GrantCeremonyView {
  /** The server's sentence (cor:acl:140:02, ruling 0258), or null when this person cannot read a node it names. */
  summary: string | null;
  /** The requester's own words, shown labelled as theirs; never part of the server's sentence. */
  requesterReason: string;
  /**
   * Who wrote that reason: the one who asked for the GRANT (`grants.requested_by_*`), and the worker it came through. Null name: the
   * person was erased, and the link went with them (cor:acl:140:08). Never the account that asked for this signature.
   */
  reasonAuthor: ReasonAuthor;
  /** Who asked for this SIGNATURE (the signing request's requester). Often a different account from the reason's author. */
  requester: { name: string; via: string | null };
  /**
   * #8368: the holder by its id (the value the signed payload binds, cor:acl:140:09) and its name, which can change and is shown only
   * beside the id. A null name: the holder is gone or unnamed; the id still says who.
   */
  holder: { kind: 'user' | 'agent' | 'worker' | 'app'; id: string; name: string | null };
  app: { urn: string };
  startsAt: string | null;
  expiresAt: string | null;
  maxUses: number | null;
  requestExpiresAt: string;
  /** hadron-internal#247: why this viewer cannot sign it (one sentence; a worker-asked or unreadable grant names `revokeGrant`), or null when they can; `canSign` is exactly `unsignableReason === null`. Only ever on a view the issuer gate admitted. */
  unsignableReason: string | null;
}

export type GrantProofResult =
  | { outcome: 'open'; view: GrantCeremonyView; canSign: boolean; /** For the route's cookie; never in the body. */ sessionNonce?: string }
  | { outcome: 'ended'; state: string; /** hadron-internal#247: the sentence for this state. */ unsignableReason: string | null };

export async function requesterOf(tx: Prisma.TransactionClient, r: { requesterUserId: string | null; requesterAppId: string | null; requesterWorkerId: string | null }) {
  const [user, app, worker] = await Promise.all([
    r.requesterUserId ? tx.user.findUnique({ where: { id: r.requesterUserId }, select: { handle: true } }) : null,
    r.requesterAppId ? tx.app.findUnique({ where: { id: r.requesterAppId }, select: { name: true } }) : null,
    r.requesterWorkerId ? tx.worker.findUnique({ where: { id: r.requesterWorkerId }, select: { name: true } }) : null,
  ]);
  return { name: user?.handle ?? app?.name ?? 'someone', via: worker?.name ?? null };
}

/**
 * Who asked for the grant, and so wrote its reason: the person by handle (null once erased) and the worker the request came through; or, when
 * a headless run asked (#3753, `requested_by_run_id`), `run: true` with no name, so the page never calls a run's request an erased person's.
 */
/**
 * Who wrote a grant's reason. #4175: when an install copied an agent's grant request (`requested_by_agent_id`), `agent` names that agent
 * (null name once it is deleted), so the page says the agent's author asked, never the installing person and never an erased person.
 */
export interface ReasonAuthor { name: string | null; via: string | null; run: boolean; agent: { name: string | null } | null }

export async function reasonAuthorOf(tx: Prisma.TransactionClient, g: Pick<GrantRow, 'requested_by_user_id' | 'requested_by_worker_id' | 'requested_by_run_id' | 'requested_by_agent_id'>): Promise<ReasonAuthor> {
  const [user, worker, agent] = await Promise.all([
    g.requested_by_user_id ? tx.user.findFirst({ where: { id: g.requested_by_user_id, deletedAt: null }, select: { handle: true } }) : null,
    g.requested_by_worker_id ? tx.worker.findUnique({ where: { id: g.requested_by_worker_id }, select: { name: true } }) : null,
    g.requested_by_agent_id ? tx.agent.findFirst({ where: { id: g.requested_by_agent_id, deletedAt: null }, select: { name: true } }) : null,
  ]);
  return {
    name: user?.handle ?? null, via: worker?.name ?? null, run: g.requested_by_run_id !== null,
    agent: g.requested_by_agent_id ? { name: agent?.name ?? null } : null,
  };
}

export async function holderName(tx: Prisma.TransactionClient, h: { kind: string; id: string }): Promise<string | null> {
  switch (h.kind) {
    case 'user': return (await tx.user.findUnique({ where: { id: h.id }, select: { handle: true } }))?.handle ?? null;
    case 'agent': return (await tx.agent.findUnique({ where: { id: h.id }, select: { name: true } }))?.name ?? null;
    case 'worker': return (await tx.worker.findUnique({ where: { id: h.id }, select: { name: true } }))?.name ?? null;
    default: return (await tx.app.findUnique({ where: { id: h.id }, select: { name: true } }))?.name ?? null;
  }
}

/**
 * The summary as this person may read it: every node the grant names is resolved to its URN behind the prover's own read
 * gate. A node the prover cannot read, a deleted one, or a summary that cannot be written is null: the page then shows no
 * sentence and offers no signing (a person never signs terms they could not read).
 */
export async function summaryFor(ctx: Context, tx: Prisma.TransactionClient, g: GrantRow, appUrn: string): Promise<string | null> {
  // #9262 (QAAI = A): the sentence is written from the code list's definition, while the stored row holds the same meaning, as grant
  // creation and the issuer gate read it. A lagging row gives no sentence, so nothing is signed against a second definition.
  const action = await registeredDefinition(tx, g.action);
  if (!action || !g.action_values || typeof g.action_values !== 'object' || Array.isArray(g.action_values)) return null;
  const values = g.action_values as Record<string, unknown>;
  const refs: Record<string, { urn: string }> = {};
  const automations: Record<string, 'schedule' | 'webhook'> = {};
  for (const p of action.parameters) {
    if (p.type === 'automation-ref') {
      // #5412: a live schedule or webhook of the grant's own App shows as its kind and id; a gone or foreign one makes the sentence
      // unsignable, never a guess. An absent key (the parameter is optional) restricts nothing and names nothing.
      const id = values[p.name];
      if (id === undefined) continue;
      if (typeof id !== 'string') return null;
      const live = { id, appId: g.app_id, deletedAt: null };
      const [schedule, webhook] = await Promise.all([tx.agentSchedule.findFirst({ where: live, select: { id: true } }), tx.agentWebhook.findFirst({ where: live, select: { id: true } })]);
      if ((schedule ? 1 : 0) + (webhook ? 1 : 0) !== 1) return null;
      automations[id] = schedule ? 'schedule' : 'webhook';
      continue;
    }
    if (p.type === 'secret-ref') {
      // #3998: the secret shows as its canonical App secret URN (urn-lib-js 0.0.22). A gone or foreign secret is unsignable.
      const id = values[p.name];
      if (typeof id !== 'string') continue;
      const secret = await tx.secret.findFirst({ where: { id, ownerType: 'app', ownerId: g.app_id }, select: { name: true } });
      if (!secret) return null;
      try {
        const app = parseUrnV2(appUrn);
        refs[id] = { urn: composeAppSecretUrnV2(app.root, app.segments[0], secret.name) };
      } catch { return null; }
      continue;
    }
    if (p.type === 'worker-ref') {
      // #4855: each worker the grant names shows as its canonical worker URN (the App's root and slug, the worker's stored slug). A worker
      // that is gone or of another App makes the sentence unsignable, never a guess. Retired workers still resolve (retirement keeps the slug and URN).
      const value = values[p.name];
      let app: ReturnType<typeof parseUrnV2>;
      try { app = parseUrnV2(appUrn); } catch { return null; }
      for (const id of Array.isArray(value) ? value : [value]) {
        if (typeof id !== 'string' || Object.prototype.hasOwnProperty.call(refs, id)) continue;
        const named = await tx.worker.findFirst({ where: { id, appId: g.app_id }, select: { slug: true } });
        if (!named) return null;
        try { refs[id] = { urn: composeWorkerUrnV2(app.root, app.segments[0]!, named.slug) }; } catch { return null; }
      }
      continue;
    }
    if (p.type === 'memory-ref') {
      // #5321 (memory.read's two forms): a single value that is the grant's App's own organization shows as that organization's
      // canonical URN (form (a)); otherwise each named memory shows as its canonical memory URN (form (b)). A memory the prover cannot
      // read, a gone one, and any other id make the sentence unsignable, never a guess.
      const value = values[p.name];
      if (typeof value === 'string') {
        const org = await tx.organization.findFirst({ where: { id: value, deletedAt: null, apps: { some: { id: g.app_id } } }, select: { urn: true } });
        if (org) {
          try { refs[value] = { urn: emitEntityUrnV2('org', org.urn) }; } catch { return null; }
          continue;
        }
      }
      for (const id of Array.isArray(value) ? value : [value]) {
        if (typeof id !== 'string' || Object.prototype.hasOwnProperty.call(refs, id)) continue;
        const memory = await tx.memory.findFirst({ where: { id, deletedAt: null }, select: { urn: true } });
        if (!memory || !(await isMemoryReadableCached(ctx, id))) return null;
        try { refs[id] = { urn: emitEntityUrnV2('mem', memory.urn) }; } catch { return null; }
      }
      continue;
    }
    if (p.type !== 'node-ref') continue;
    // A single value or a list of them (a batch grant names several nodes): every entry is resolved behind the prover's read gate,
    // and one the prover cannot read withholds the whole sentence. Anything that is not an id is left for the renderer to refuse.
    const value = values[p.name];
    for (const id of Array.isArray(value) ? value : [value]) {
      if (typeof id !== 'string' || id === '*' || Object.prototype.hasOwnProperty.call(refs, id)) continue;
      const node = await tx.node.findFirst({ where: { id, deletedAt: null }, select: { loc: true, memoryId: true } });
      if (!node || !(await isMemoryReadableCached(ctx, node.memoryId))) return null;
      const memory = await tx.memory.findUnique({ where: { id: node.memoryId }, select: { urn: true } });
      if (!memory) return null;
      refs[id] = { urn: safeNodeUrnV2(memory.urn, node.loc) };
    }
  }
  try {
    return renderGrantSummary({ action, app: { urn: appUrn }, values, refs, automations });
  } catch (e) {
    if (e instanceof GrantSummaryError) return null;
    throw e;
  }
}

/**
 * The proof step. Verifies the assertion over the request-bound proof challenge OUTSIDE any transaction, then in one
 * transaction: anchors the prover (exclusive, as node signing's proof), spends the proof ceremony, and refuses unless the
 * prover may ISSUE the grant. Only then are the terms built and, when the prover can read every node they name, the one
 * signing ceremony minted. #4546: a cryptographically valid proof is consumed for both unknown and ineligible requests;
 * a known OPEN request then records only the refusal time in a separate bounded transaction. The bare refusal is thrown
 * AFTER the proof commit, even if observation fails. Consuming unknown
 * proofs too prevents the prover using their own credential counter as a grant-existence oracle. Invalid proofs still roll
 * back. The request state and signature/activation permissions never change.
 */
export async function proveForGrantSigning(db: PrismaClient, a: {
  requestId: string; ceremonyId: string; browserNonceHash: string;
  credentialId: Buffer; assertion: AssertionParts; rpId: string; origins: string[];
}): Promise<GrantProofResult> {
  const cred = await loadCredential(db, a.credentialId);
  if (!cred || cred.revoked_at !== null || cred.enrollment_rp_id !== a.rpId) throw new CeremonyRefused();
  let verified;
  try {
    verified = await verifyCeremonyAssertion({
      assertion: a.assertion,
      credential: { passkeyId: cred.id, ownerId: cred.owner_id, credentialId: cred.credential_id, publicKey: cred.public_key, counter: cred.counter },
      expectedChallenge: grantProofChallenge(a.requestId, a.ceremonyId), rpId: a.rpId, origins: a.origins,
    });
  } catch { throw new CeremonyRefused(); }

  const result = await db.$transaction<GrantProofResult | { outcome: 'refused'; observation?: GrantRefusalObservation }>(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'user', id: cred.owner_id }], 'exclusive');
    const ctx = await personContext(tx, cred.owner_id);
    if (!ctx) throw new CeremonyRefused();
    const decided = await decideCeremonyAssertion(tx, { ceremonyId: a.ceremonyId, browserNonceHash: a.browserNonceHash, purpose: 'GRANT_SIGN_PROOF', verified: verified.snapshot });
    if (!decided || decided.ownerId !== cred.owner_id) throw new CeremonyRefused();

    const row = await tx.grantSigningRequest.findUnique({ where: { id: a.requestId } });
    // #5001: an item of a selection is signed only on its selection's page; here it is unknown, with no observation.
    if (!row || row.selectionId) return { outcome: 'refused' };
    const grantApp = await tx.grant.findUnique({ where: { id: row.grantId }, select: { appId: true, action: true } });
    if (!grantApp) return { outcome: 'refused' };
    // The issuer gate before anything about the grant: someone who may not issue it learns nothing, not even that it exists.
    if (!(await mayIssue(ctx, grantApp.action, grantApp.appId, row.grantId))) {
      const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`;
      return { outcome: 'refused', observation: { requestId: row.id, grantId: row.grantId, attemptedAt: now } };
    }

    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`;
    const state = effectiveRequestState(row, now);
    if (state !== 'open') return endedAnswer(state.toUpperCase());
    const g = await readGrant(tx, row.grantId, grantApp.appId);
    if (!g) throw new CeremonyRefused();
    const ended = grantEnded(g, row, now);
    if (ended) return endedAnswer(ended);

    const app = await tx.app.findUnique({ where: { id: g.app_id }, select: { urn: true } });
    if (!app) throw new CeremonyRefused();
    const appUrn = emitEntityUrnV2('app', app.urn);
    const holder = holderOf(g);
    const summary = await summaryFor(ctx, tx, g, appUrn);
    const view: GrantCeremonyView = {
      summary,
      requesterReason: g.reason,
      reasonAuthor: await reasonAuthorOf(tx, g),
      requester: await requesterOf(tx, row),
      holder: { kind: holder.kind, id: holder.id, name: await holderName(tx, holder) },
      app: { urn: appUrn },
      startsAt: g.starts_at?.toISOString() ?? null,
      expiresAt: g.expires_at?.toISOString() ?? null,
      maxUses: g.max_uses,
      requestExpiresAt: row.expiresAt.toISOString(),
      unsignableReason: unsignableReasonOf(g, summary, await personHolderOutsideApp(tx, g)),
    };
    // As node signing: the signing ceremony is bound to a FRESH server-chosen browser nonce (no fixation), and a newer proof
    // in this browser retires this person's earlier GRANT_SIGN ceremony. Only GRANT_SIGN rows of THIS prover: a node proof
    // never touches a grant ceremony, and a grant proof never touches a node one or another person's. The retirement comes
    // BEFORE the can't-sign answer (Rodolfo P3-2, #3805): a proof that finds the terms unreadable must not leave an earlier
    // ceremony in this browser able to sign them.
    const sessionNonce = randomBytes(32).toString('base64url');
    await tx.$executeRaw`UPDATE passkey_ceremonies SET consumed_at = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE purpose = 'GRANT_SIGN' AND user_id = ${cred.owner_id}
        AND browser_nonce_hash IN (${a.browserNonceHash}, ${sha256Hex(sessionNonce)}) AND consumed_at IS NULL`;
    // One judgement: the reason and `canSign` can not drift apart.
    if (view.unsignableReason !== null) return { outcome: 'open' as const, view, canSign: false };
    // #8365: the ceremony's id is minted first: on a v2 request it is the attempt's nonce inside the bytes it signs.
    const signingCeremonyId = randomBytes(32).toString('base64url');
    let challenge: Buffer;
    try { challenge = grantSigningChallenge(row, signingCeremonyId); } catch { return endedAnswer('STALE'); }
    await tx.$executeRaw`INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at, user_id, kind)
      VALUES (${signingCeremonyId}, 'GRANT_SIGN', ${sha256Hex(sessionNonce)}, ${sha256Hex(challenge)},
              (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${GRANT_SIGN_TTL_SECONDS}), ${cred.owner_id}, 'sign')`;
    return { outcome: 'open' as const, view, canSign: true, sessionNonce };
  });
  if (result.outcome === 'refused') {
    if (result.observation) await recordGrantRefusalObservation(db, result.observation);
    throw new CeremonyRefused();
  }
  return result;
}

/**
 * `/challenge`: the signing challenge of the ONE live GRANT_SIGN ceremony this browser's proof minted for THIS request, read
 * back and never minted again. Anything else is the one refusal.
 */
export async function currentGrantSigningChallenge(db: PrismaClient, a: { requestId: string; browserNonceHash: string; rpId: string }): Promise<{
  ceremonyId: string; challenge: string; rpId: string; allowCredentials: string[];
}> {
  const row = await db.grantSigningRequest.findUnique({ where: { id: a.requestId } });
  if (!row) throw new CeremonyRefused();
  // #8365: a v2 challenge depends on the ceremony's own id, so the live ceremonies of this browser nonce are read and the one whose
  // stored challenge is THIS request's attempt is taken. Each proof binds its ceremony to a fresh nonce, so there is at most one; the
  // limit only bounds the read.
  const live = await db.$queryRaw<Array<{ id: string; user_id: string | null; challenge_hash: string }>>`
    SELECT id, user_id, challenge_hash FROM passkey_ceremonies
     WHERE purpose = 'GRANT_SIGN' AND browser_nonce_hash = ${a.browserNonceHash}
       AND consumed_at IS NULL AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
     ORDER BY created_at DESC LIMIT 8`;
  let cer: { id: string; user_id: string | null } | undefined;
  let challenge: Buffer | undefined;
  for (const c of live) {
    let mine: Buffer;
    try { mine = grantSigningChallenge(row, c.id); } catch { throw new CeremonyRefused(); }
    if (c.challenge_hash === sha256Hex(mine)) { cer = c; challenge = mine; break; }
  }
  if (!cer?.user_id || !challenge) throw new CeremonyRefused();
  const creds = await db.$queryRaw<Array<{ credential_id: Buffer }>>`SELECT credential_id FROM passkey_credentials
    WHERE owner_id = ${cer.user_id} AND revoked_at IS NULL AND enrollment_rp_id = ${a.rpId}`;
  return { ceremonyId: cer.id, challenge: challenge.toString('base64url'), rpId: a.rpId, allowCredentials: creds.map((c) => Buffer.from(c.credential_id).toString('base64url')) };
}

interface Located {
  request: RequestPins & { state: string; expiresAt: Date }; appId: string; action: string; anchors: AuthorityAnchor[];
  app: { organizationId: string | null; ownerUserId: string | null }; signerId: string;
  /** #8417: the organizations other than the App's that the grant's named memories and Agents lead to; anchored with the App's. */
  issuerOrgs: string[];
}

/** The unlocked pre-read that NAMES the anchors and rows to lock. It authorizes nothing: everything is read again under the locks. */
async function locate(db: PrismaClient, a: { requestId: string; ceremonyId: string }, o: { issuerRows: boolean }): Promise<Located> {
  const request = await db.grantSigningRequest.findUnique({ where: { id: a.requestId } });
  // #5001: a selection item never completes or declines through the one-grant ceremony.
  if (!request || request.selectionId) throw new CeremonyRefused();
  const grant = await db.grant.findUnique({ where: { id: request.grantId }, select: { appId: true, action: true, values: true } });
  if (!grant) throw new CeremonyRefused();
  const app = await db.app.findUnique({ where: { id: grant.appId }, select: { organizationId: true, ownerUserId: true } });
  if (!app) throw new CeremonyRefused();
  const [peek] = await db.$queryRaw<Array<{ user_id: string | null }>>`
    SELECT user_id FROM passkey_ceremonies WHERE id = ${a.ceremonyId} AND purpose = 'GRANT_SIGN'`;
  if (!peek?.user_id) throw new CeremonyRefused();
  // #8417: the issuer rule may read rows of another organization (a named memory's, an Agent's): anchor it as the App's own.
  // A decline holds none of this (QAAV = A), so it anchors none.
  const issuerOrgs = o.issuerRows ? await issuerRuleOrgs(db, [{ action: grant.action, action_values: grant.values }], app.organizationId) : [];
  const anchors: AuthorityAnchor[] = [
    { kind: 'app', id: grant.appId },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...issuerOrgs.map((id) => ({ kind: 'org' as const, id })),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
  ];
  return { request, appId: grant.appId, action: grant.action, anchors, app, signerId: peek.user_id, issuerOrgs };
}

/**
 * Lock, then judge on one clock read. Returns what the writes need; throws `CeremonyRefused` for anything about the
 * ceremony, and a typed `GrantSigningRefusal` for what the completion itself refuses.
 */
async function lockAndJudge(tx: Prisma.TransactionClient, txCtx: ContextBase, loc: Located, a: {
  requestId: string; ceremonyId: string; browserNonceHash: string; credentialId: Buffer;
}, judged: () => void) {
  // S4: secret before ceremony/grant/request/credential, matching protection and reveal.
  const pre=await readGrant(tx,loc.request.grantId,loc.appId);
  // #8417: the read-client issuer rule reads the secret, its newest version and its events, which are written under the secret
  // row's lock: held for every action that rule judges (`secret.use` as well as `secret.reveal`).
  if(pre && readsSecret(pre.action)) {
   const secretId=(pre.action_values as Record<string,unknown>).secret;
   if(typeof secretId!=='string' || !(await lockSecretRow(tx,secretId))) throw new CeremonyRefused();

  }
  if(pre?.action==='secret.reveal' && pre.worker_id) await tx.$queryRaw`SELECT id FROM workers WHERE id=${pre.worker_id} FOR SHARE`;
  // The App's owner and org must still be the ones whose anchors we hold.
  const [app] = await tx.$queryRaw<Array<{ organization_id: string | null; owner_user_id: string | null }>>`
    SELECT organization_id, owner_user_id FROM apps WHERE id = ${loc.appId}`;
  if (!app || app.organization_id !== loc.app.organizationId || app.owner_user_id !== loc.app.ownerUserId) throw new CeremonyRefused();
  const [cer] = await tx.$queryRaw<Array<{ user_id: string | null; challenge_hash: string | null; browser_nonce_hash: string; consumed_at: Date | null; expires_at: Date }>>`
    SELECT user_id, challenge_hash, browser_nonce_hash, consumed_at, expires_at FROM passkey_ceremonies
     WHERE id = ${a.ceremonyId} AND purpose = 'GRANT_SIGN' AND user_id = ${loc.signerId} FOR UPDATE`;
  if (!cer) throw new CeremonyRefused();
  // The signer's memberships, held so a demotion or removal that commits first is seen and one that comes later waits for this
  // commit. #8365: the App row as well as the org row, as the GraphQL manage doors hold them (#3307), because an owner-role App
  // member is a manager (cor:acl:140:04). Every door that DELETES a membership row takes an authority anchor this transaction holds
  // shared, exclusive and before any row (leaveApp and removeAppMember the App, an org departure the org, a merge or an erasure
  // the signer), so those serialize on the anchor and cannot cycle with this row lock. A role CHANGE (the GraphQL ensureAppMember
  // door) takes the anchors SHARED, as this transaction does, so it does not serialize on them: it updates the row, and the row
  // lock taken here is what makes it wait for this commit (or be seen when it commits first). Pins, including the real leaveApp
  // and the ensureAppMember door: grantSigningCompletion8365.test.ts.
  await lockAppManagerMemberships(tx, loc.signerId, { id: loc.appId, organizationId: loc.app.organizationId, ownerUserId: loc.app.ownerUserId });
  // #8417 (QAAX = all): every other row the issuer rule reads, from the grant's stored values (issuerRuleRows.ts lists them).
  if (!pre || !(await lockIssuerRuleRows(tx, loc.signerId, [pre], loc.app.organizationId, loc.issuerOrgs))) throw new CeremonyRefused();
  // Through the module export: the reverse-order race pins pause a real completion right after this lock.
  if (!(await grantLocks.lockGrantForSigning(tx, loc.request.grantId, loc.appId))) throw new CeremonyRefused();
  const g = await readGrant(tx, loc.request.grantId, loc.appId);
  if (!g) throw new CeremonyRefused();
  if(g.action==='secret.reveal') {
   const secretId=(g.action_values as Record<string,unknown>).secret;
   if(pre?.action!=='secret.reveal' || g.worker_id!==pre.worker_id || typeof secretId!=='string' || secretId!==(pre.action_values as Record<string,unknown>).secret) throw new CeremonyRefused();
   await requireProtectedSecretHolder(tx,secretId,loc.signerId,g.worker_id === null ? g.user_id : null);
  }
  const [request] = await tx.$queryRaw<Array<{ id: string; grant_id: string; version: number; terms_hash: string; payload_version: string; state: string; expires_at: Date }>>`
    SELECT id, grant_id, version, terms_hash, payload_version, state, expires_at FROM grant_signing_requests WHERE id = ${a.requestId} FOR UPDATE`;
  if (!request || request.grant_id !== g.id) throw new CeremonyRefused();
  const pins: RequestPins = { id: request.id, grantId: request.grant_id, version: request.version, termsHash: request.terms_hash, payloadVersion: request.payload_version };
  const [credential] = await tx.$queryRaw<Array<CredentialRow & { window_ends_at: Date | null; window_outcome: string | null }>>`
    SELECT id, owner_id, credential_id, public_key, counter, revoked_at, enrollment_rp_id, window_ends_at, window_outcome
      FROM passkey_credentials WHERE credential_id = ${a.credentialId} AND owner_id = ${loc.signerId} FOR UPDATE`;
  // ONE clock read, after the last lock: every deadline below is judged on it.
  const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`;

  // The ceremony: this browser's, unspent, unexpired, bound to THIS request by its challenge.
  let challenge: Buffer;
  try { challenge = grantSigningChallenge(pins, a.ceremonyId); } catch { throw new CeremonyRefused(); }
  if (cer.consumed_at || cer.expires_at.getTime() <= now.getTime() || cer.browser_nonce_hash !== a.browserNonceHash
      || cer.challenge_hash !== sha256Hex(challenge)) {
    throw new CeremonyRefused();
  }
  // #8365 item 2: from here every refusal judged THIS ceremony, so the caller spends it after the rollback.
  judged();
  // The request, then the grant.
  const state = effectiveRequestState({ state: request.state, expiresAt: request.expires_at }, now);
  if (state !== 'open') throw new GrantSigningRefusal('SIGNING_REQUEST_ENDED', 'This signing request has ended.', { state: state.toUpperCase() });
  const ended = grantEnded(g, pins, now);
  if (ended) throw new GrantSigningRefusal('SIGNING_REQUEST_ENDED', 'This grant can no longer be signed.', { state: ended });
  // The rows held above were named from the grant as first read: one whose action or named inputs changed since is not covered by
  // them, so it is not judged (a change of terms moves its version, which `grantEnded` already ended; this keeps the locks honest).
  if (!pre || !sameIssuerInputs(pre, g)) throw new GrantSigningRefusal('SIGNING_REQUEST_ENDED', 'This grant can no longer be signed.', { state: 'STALE' });
  // The signer must still be able to ISSUE the grant (cor:acl:140:04), judged under the locks on the transaction's context.
  if (!(await mayIssue(txCtx, g.action, g.app_id, g.id))) throw new GrantSigningRefusal('SIGNER_NOT_ELIGIBLE', 'You can no longer issue this grant.');
  // hadron-internal#121, #248: nobody signs it (the proof already showed it as not signable).
  if (await grantNotSignable(tx, g)) throw new GrantSigningRefusal('SIGNER_NOT_ELIGIBLE', 'This grant cannot be signed.');
  // #8365 item 1 (QAAH = A, cor:acl:140:07): the signer must still be able to read the summary, judged again here, inside the
  // completion's transaction and after its locks, as a selection's completion judges it. The issuer rule's rows are held
  // (lockIssuerRuleRows); a node the summary names only as `entryNode` or `compiledNode` is read, not locked, so a loss of access
  // that commits between this read and the commit is not seen (#9224 SECURITY P3-1). Same answer as the other grants nobody
  // signs: no node, holder or term is named.
  if (!(await signerCanReadSummary(tx, loc.signerId, g))) throw new GrantSigningRefusal('SIGNER_NOT_ELIGIBLE', 'This grant cannot be signed.');
  // #4001/#4594: historical pending rows must also obey the finite deletion rule at activation. Judged only here, after the ceremony's
  // binding to this request, the request state and the issuer check: the typed answer (#4635) must not tell a caller who is not the proven
  // issuer of this grant one of its terms.
  const limit = autoDeleteLimitRefusal(['secret.reveal', 'secret.use'].includes(g.action) && (g.action_values as Record<string, unknown>)?.['auto-delete'] === 'delete', g.expires_at, g.max_uses);
  if (limit) throw new GrantSigningRefusal('SECRET_AUTO_DELETE_NEEDS_LIMIT', limit.message);
  // The credential: the signer's own, unrevoked, enrolled under this RP ID.
  const rpId = passkeyRpId();
  if (!credential || credential.revoked_at !== null || credential.enrollment_rp_id !== rpId) {
    throw new GrantSigningRefusal('SIGNATURE_NOT_VERIFIED', 'The signature did not verify.');
  }
  // Ruling 0257: a first passkey still in its cooling-off window cannot sign a grant. Refused, nothing recorded; the window is
  // judged on the clock read after the locks. (No other activator: the person signs again once the window ends.)
  if (credential.window_outcome === null && credential.window_ends_at !== null && credential.window_ends_at.getTime() > now.getTime()) {
    throw new GrantSigningRefusal('PASSKEY_COOLING_OFF', 'This passkey is still in its cooling-off period.');
  }
  return { g, pins, credential, rpId };
}

/** #8365 item 1: whether the signer, as themself on this transaction, can read every node, memory and ref the summary names. Also the selection's per-item judgement. */
export async function signerCanReadSummary(tx: Prisma.TransactionClient, signerId: string, g: GrantRow): Promise<boolean> {
  const signer = await personContext(tx, signerId);
  const app = await tx.app.findUnique({ where: { id: g.app_id }, select: { urn: true } });
  if (!signer || !app) return false;
  return (await summaryFor(signer, tx, g, emitEntityUrnV2('app', app.urn))) !== null;
}

/**
 * Complete: ONE transaction judges everything under its locks, then spends the ceremony, verifies the assertion, records the
 * signature, completes the request, activates the grant (the signer becomes its issuer) and writes one ACTIVATE event. A
 * ceremony problem is `CeremonyRefused`; what the completion itself refuses is a typed `GrantSigningRefusal`.
 */
export async function completeGrantSigning(db: PrismaClient, a: {
  requestId: string; ceremonyId: string; browserNonceHash: string; credentialId: Buffer; assertion: AssertionParts;
}): Promise<void> {
  const loc = await locate(db, a, { issuerRows: true });
  const ctx = { db, userId: loc.signerId, roles: [] } as unknown as Context;
  let judged = false;
  try {
    await completeInTx(db, ctx, loc, a, () => { judged = true; }, () => { judged = false; });
  } catch (e) {
    if (judged && e instanceof GrantSigningRefusal) {
      await spendJudgedCeremony(db, { id: a.ceremonyId, browserNonceHash: a.browserNonceHash, purpose: 'GRANT_SIGN' });
    }
    throw e;
  }
}

async function completeInTx(db: PrismaClient, ctx: Context, loc: Located, a: {
  requestId: string; ceremonyId: string; browserNonceHash: string; credentialId: Buffer; assertion: AssertionParts;
}, judged: () => void, attemptStarts: () => void): Promise<void> {
  await withAuthorizedTx(ctx, loc.anchors, async () => undefined, async (tx, txCtx) => {
    attemptStarts();
    const { g, pins, credential, rpId } = await lockAndJudge(tx, txCtx, loc, a, judged);
    if (!(await consumeCeremony(tx, { id: a.ceremonyId, browserNonceHash: a.browserNonceHash, purpose: 'GRANT_SIGN' }))) throw new CeremonyRefused();
    let newCounter: number;
    try {
      ({ newCounter } = await verifySigningAssertion({
        assertion: a.assertion,
        credential: { credentialId: credential.credential_id, publicKey: credential.public_key, counter: credential.counter },
        payload: grantAttemptPayload(pins, a.ceremonyId),
        rpId,
        origins: signingCeremonyOrigins(),
      }));
    } catch (e) {
      if (e instanceof SigningNotConfiguredError) throw e;
      throw new GrantSigningRefusal('SIGNATURE_NOT_VERIFIED', 'The signature did not verify.');
    }
    await tx.$executeRaw`UPDATE passkey_credentials
       SET last_used_at = GREATEST(COALESCE(last_used_at, registered_at), (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)),
           counter = GREATEST(counter, ${BigInt(newCounter)})
     WHERE id = ${credential.id}`;
    const holder = holderOf(g);
    const signature = await tx.grantSignature.create({
      data: {
        grantId: g.id, signingRequestId: pins.id, signerId: loc.signerId, passkeyCredentialId: credential.id,
        version: pins.version, termsHash: pins.termsHash, holderKind: holder.kind, holderId: holder.id,
        payloadVersion: pins.payloadVersion, rpId,
        // #8365: the attempt's nonce, kept with the other signed values so a verifier rebuilds the bytes from the record alone.
        attemptNonce: grantPayloadHasAttempt(pins.payloadVersion) ? a.ceremonyId : null,
        authenticatorData: new Uint8Array(a.assertion.authenticatorData),
        clientDataJson: new Uint8Array(a.assertion.clientDataJson),
        signature: new Uint8Array(a.assertion.signature),
      },
      select: { id: true },
    });
    // The request completes BEFORE the grant activates: the activation's stale trigger then ends only the OTHER open requests.
    await tx.$executeRaw`UPDATE grant_signing_requests SET state = 'completed' WHERE id = ${pins.id} AND state = 'open'`;
    // The guard stamps activated_at with the database clock and makes the signer the issuer (cor:acl:140:04).
    await tx.$executeRaw`UPDATE grants
       SET activated_at = (clock_timestamp() AT TIME ZONE 'UTC'), verification_kind = 'passkey', verified_by = ${loc.signerId},
           signature_id = ${signature.id}, updated_at = (clock_timestamp() AT TIME ZONE 'UTC')
     WHERE id = ${g.id}`;
    await tx.grantEvent.create({ data: { grantId: g.id, appId: g.app_id, action: 'ACTIVATE', actorUserId: loc.signerId } });
    await ensureSecretReadClient(tx, g, loc.signerId);
  }, { lockMode: 'shared' });
}

/**
 * #3998/#4000: a secret grant requested through the grant path (not `issueSecretReadClient`) has no client row yet. Signing
 * creates it: the signer is the issuer, fixed here and never changed; the client is self-issued when the holder is that person.
 * Idempotent for a grant `issueSecretReadClient` already gave a row.
 */
export async function ensureSecretReadClient(tx: Prisma.TransactionClient, g: GrantRow, signerId: string): Promise<void> {
  if (g.action !== 'secret.reveal' && g.action !== 'secret.use') return;
  const values = (g.action_values ?? {}) as Record<string, unknown>;
  const secretId = typeof values.secret === 'string' ? values.secret : null;
  if (!secretId) return;
  const existing=await tx.secretReadClient.findUnique({where:{grantId:g.id},select:{id:true,issuedToOwnWorker:true}});
  const secret = await tx.secret.findFirst({ where: { id: secretId, ownerType: 'app', ownerId: g.app_id }, select: { name: true } });
  if (!secret) return;
  const held=g.worker_id ? await tx.$queryRaw<Array<{held_by_user_id:string|null}>>`SELECT held_by_user_id FROM workers WHERE id=${g.worker_id}` : [];
  const issuedToOwnWorker=g.worker_id!==null && held[0]?.held_by_user_id===signerId;
  if(existing){
   if(existing.issuedToOwnWorker===null) await tx.secretReadClient.update({where:{id:existing.id},data:{issuedToOwnWorker}});
   return;
  }
  await tx.secretReadClient.create({
    data: { id: generateId(), grantId: g.id, appId: g.app_id, secretId, secretName: secret.name, issuerUserId: signerId, selfIssued: g.user_id === signerId, issuedToOwnWorker },
  });
}

/** Decline: the proven issuer's own signing ceremony turns the request down. The grant stays pending. */
export async function declineGrantSigning(db: PrismaClient, a: { requestId: string; ceremonyId: string; browserNonceHash: string }): Promise<void> {
  const loc = await locate(db, a, { issuerRows: false });
  const ctx = { db, userId: loc.signerId, roles: [] } as unknown as Context;
  await withAuthorizedTx(ctx, loc.anchors, async () => undefined, async (tx, txCtx) => {
    const [app] = await tx.$queryRaw<Array<{ organization_id: string | null; owner_user_id: string | null }>>`
      SELECT organization_id, owner_user_id FROM apps WHERE id = ${loc.appId}`;
    if (!app || app.organization_id !== loc.app.organizationId || app.owner_user_id !== loc.app.ownerUserId) throw new CeremonyRefused();
    const [cer] = await tx.$queryRaw<Array<{ challenge_hash: string | null }>>`
      SELECT challenge_hash FROM passkey_ceremonies WHERE id = ${a.ceremonyId} AND purpose = 'GRANT_SIGN' AND user_id = ${loc.signerId} FOR UPDATE`;
    if (!cer) throw new CeremonyRefused();
    if (!(await grantLocks.lockGrantForSigning(tx, loc.request.grantId, loc.appId))) throw new CeremonyRefused();
    const [request] = await tx.$queryRaw<Array<{ id: string; grant_id: string; version: number; terms_hash: string; payload_version: string; state: string; expires_at: Date }>>`
      SELECT id, grant_id, version, terms_hash, payload_version, state, expires_at FROM grant_signing_requests WHERE id = ${a.requestId} FOR UPDATE`;
    if (!request) throw new CeremonyRefused();
    let challenge: Buffer;
    try {
      challenge = grantSigningChallenge({ id: request.id, grantId: request.grant_id, version: request.version, termsHash: request.terms_hash, payloadVersion: request.payload_version }, a.ceremonyId);
    } catch { throw new CeremonyRefused(); }
    if (cer.challenge_hash !== sha256Hex(challenge)) throw new CeremonyRefused();
    if (!(await consumeCeremony(tx, { id: a.ceremonyId, browserNonceHash: a.browserNonceHash, purpose: 'GRANT_SIGN' }))) throw new CeremonyRefused();
    if (!(await mayIssue(txCtx, loc.action, loc.appId, loc.request.grantId))) throw new GrantSigningRefusal('SIGNER_NOT_ELIGIBLE', 'You can no longer issue this grant.');
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`;
    const state = effectiveRequestState({ state: request.state, expiresAt: request.expires_at }, now);
    if (state !== 'open') throw new GrantSigningRefusal('SIGNING_REQUEST_ENDED', 'This signing request has ended.', { state: state.toUpperCase() });
    const n = await tx.$executeRaw`UPDATE grant_signing_requests SET state = 'declined' WHERE id = ${request.id} AND state = 'open'`;
    if (n !== 1) throw new GrantSigningRefusal('SIGNING_REQUEST_ENDED', 'This signing request has ended.');
  }, { lockMode: 'shared' });
}
