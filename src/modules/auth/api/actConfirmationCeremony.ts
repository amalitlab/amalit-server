/**
 * #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040, hrn:node:hadronmemory.com:specs:cor:sec:070:02): the server page's half
 * of a passkey-confirmed act, the shape of the protected secret change's ceremony (`changeCeremony.ts`):
 *
 * 1. a proof, over a generic challenge that reveals nothing about the request, with the requester's own passkey; only then
 *    does the page learn what the request is;
 * 2. the completion, an assertion over a challenge that binds the request's identity, act, terms and deadline and the
 *    completion ceremony's own id (#7240), which runs the act's own door again for the requester, with the completion in
 *    the context (`requests.ts`): the door re-judges every gate and consumes the confirmation in its own transaction.
 *
 * A minted key's raw value and an OWNER invitation's slug exist only in the completion's answer, shown once by the page.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { authNeeds } from '../needs.js';
import { ADMIN_SCOPE_SENTENCE, LINKED_SERVERS_ADVICE, LINKED_SERVERS_LABEL, NAME_KEPT_SENTENCE, SELF_SCOPE_SENTENCE } from '../lib/accountDeletionScope.js';
import { createCeremony, decideCeremonyAssertion, newCeremonyId, verifyCeremonyAssertion, type VerifiedAssertion } from '../lib/passkeys/ceremony.js';
import type { AssertionParts } from '../lib/signing/verify.js';
import { passkeyRpId, signingCeremonyOrigins } from '../lib/signing/config.js';
import { lockAuthorityAnchors } from '../lib/auth/authorityAnchors.js';
import {
  actConfirmationEnabled,
  ActConfirmationRefused,
  type ActConfirmationCompletion,
  type ActConfirmationRequestRow,
  type StagingCredential,
} from '../lib/actConfirmation/requests.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';
import { createUserApiKeyDoor } from './graphql/schema/createUserApiKey.js';
import { orgMutations } from './graphql/schema/resolvers.mutation.org.js';

const refuse = () => new ActConfirmationRefused();
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest();
export const actProofChallenge = (requestId: string, ceremonyId: string) => hash(`hadron-act-confirmation-proof:v1\n${requestId}\n${ceremonyId}\n`);
/**
 * The request's identity, requester, act, terms and deadline are inside the approved challenge, and so is the completion
 * ceremony's own id (#7240): every completion ceremony of one request has its own challenge, so an assertion made for one
 * never counts for another, even of the same request in the same browser.
 */
export const actConfirmChallenge = (r: ActConfirmationRequestRow, ceremonyId: string) =>
  hash(JSON.stringify(['hadron-act-confirmation:v2', r.id, r.requester_id, r.act, r.terms, r.expires_at.toISOString(), ceremonyId]));

async function request(db: Pick<PrismaClient, '$queryRaw'>, id: string): Promise<ActConfirmationRequestRow | null> {
  const [r] = await db.$queryRaw<ActConfirmationRequestRow[]>`SELECT * FROM act_confirmation_requests WHERE id = ${id}`;
  return r ?? null;
}

/** A generic proof challenge: it reveals nothing about whether the request exists. */
export async function openActProof(db: PrismaClient, a: { requestId: string; browserNonceHash: string }) {
  if (!actConfirmationEnabled()) throw refuse();
  const ceremonyId = randomBytes(32).toString('base64url'), challenge = actProofChallenge(a.requestId, ceremonyId);
  await db.$executeRaw`INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at)
    VALUES (${ceremonyId}, 'ACT_CONFIRM_PROOF', ${a.browserNonceHash}, ${hash(challenge).toString('hex')},
      (clock_timestamp() AT TIME ZONE 'UTC') + interval '5 minutes')`;
  return { ceremonyId, challenge: challenge.toString('base64url') };
}

export interface ActAssertion { requestId: string; ceremonyId: string; browserNonceHash: string; credentialId: Buffer; assertion: AssertionParts }

async function verify(db: PrismaClient, a: ActAssertion, challenge: Buffer): Promise<VerifiedAssertion> {
  const c = await db.passkeyCredential.findUnique({ where: { credentialId: new Uint8Array(a.credentialId) } });
  if (!c || c.revokedAt || c.enrollmentRpId !== passkeyRpId()) throw refuse();
  try {
    return (await verifyCeremonyAssertion({ assertion: a.assertion, credential: { passkeyId: c.id, ownerId: c.ownerId,
      credentialId: Buffer.from(c.credentialId), publicKey: Buffer.from(c.publicKey), counter: c.counter }, expectedChallenge: challenge,
      rpId: passkeyRpId(), origins: signingCeremonyOrigins() })).snapshot;
  } catch { throw refuse(); }
}

type Terms = Record<string, unknown> & { door: string; credential: StagingCredential };
const termsOf = (r: ActConfirmationRequestRow) => r.terms as unknown as Terms;
const text = (v: unknown) => (typeof v === 'string' ? v : null);

/**
 * What an OWNER can do, as hrn:node:hadronmemory.com:specs:cor:dmo:040:03 (QLM) says it: only an owner or a platform
 * admin gives the owner role, or demotes or removes an owner (#7240).
 */
export const OWNER_NOTE = 'An OWNER can give the owner role, and demote or remove an owner, as long as one owner remains. Only owners and platform admins can do that; an organization admin cannot.';

/** What the page shows after the proof: one plain line for the act, then its details. Read, never written. */
async function summarize(db: PrismaClient | Prisma.TransactionClient, r: ActConfirmationRequestRow) {
  const t = termsOf(r);
  const handle = async (id: unknown) => {
    const u = typeof id === 'string' ? await db.user.findUnique({ where: { id }, select: { handle: true, name: true } }) : null;
    return u ? (u.handle ? `@${u.handle}` : u.name ?? 'an unnamed user') : 'an unknown user';
  };
  const org = async (id: unknown) => {
    const o = typeof id === 'string' ? await db.organization.findUnique({ where: { id }, select: { name: true, urn: true } }) : null;
    return o ? `${o.name} (${o.urn})` : 'an unknown organization';
  };
  const details: Array<[string, string]> = [];
  // `change` is what is asked, before approval; `done` says what happened, after it (#7225 UX P2 3). `note`, when there is
  // one, is shown before the change (#7240): it says only what the specs say.
  let change: string, done: string, note: string | null = null;
  if (r.act === 'API_KEY_MINT') {
    const label = text(t.label);
    change = label ? `Create a new API key labelled "${label}"` : 'Create a new API key with no label';
    done = label ? `The API key labelled "${label}" was created.` : 'The API key was created.';
  } else if (r.act === 'ACCOUNT_DELETE') {
    const who = await handle(t.targetUserId);
    if (t.targetUserId === r.requester_id) {
      change = `Delete your own account (${who})`; done = `Your account (${who}) was deleted. You are signed out everywhere.`;
      // hrn:node:hadronmemory.com:specs:cor:aut:020:03: deletion cuts off every credential at once. Not that the data is
      // erased: most of it is kept, hidden (#6332).
      note = 'You will be signed out everywhere, and your API keys will stop working.';
      // amalit-server#8936: on a server that has joined a registry, what the deletion reaches. On an island nothing changes.
      if (authNeeds.use('registryMode')() === 'registry') {
        const linked = await authNeeds.use('accountLinkedServers')(db, r.requester_id);
        const self = await db.user.findUnique({ where: { id: r.requester_id }, select: { identityId: true } });
        note += ` ${SELF_SCOPE_SENTENCE}${self?.identityId ? ` ${NAME_KEPT_SENTENCE}` : ''}`;
        if (linked.length > 0) {
          details.push([LINKED_SERVERS_LABEL, linked.map((s) => s.url ?? s.id).join(', ')]);
          note += ` ${LINKED_SERVERS_ADVICE}`;
        }
      }
    }
    else {
      change = `Delete the account of ${who}`; done = `The account of ${who} was deleted.`; details.push(['Reason', text(t.reason) ?? '']);
      // An administrator sees only the scope: the list of servers goes to the person by mail (D-2026-12-25-006, -011).
      if (authNeeds.use('registryMode')() === 'registry') note = ADMIN_SCOPE_SENTENCE;
    }
  } else if (t.door === 'createUserInvitation') {
    const o = await org(t.organizationId);
    note = OWNER_NOTE;
    change = `Create an invitation to become an OWNER of ${o}`;
    done = `The invitation to become an OWNER of ${o} was created.`;
    for (const [label, key] of [['Invitee name', 'name'], ['Invitee email', 'email'], ['Invitee GitHub user', 'githubUsername']] as const) {
      const v = text(t[key]); if (v) details.push([label, v]);
    }
  } else {
    const who = await handle(t.userId), o = await org(t.organizationId);
    note = OWNER_NOTE;
    change = `Make ${who} an OWNER of ${o}`;
    done = `${who} is now an OWNER of ${o}.`;
    if (t.door === 'updateOrgMember') details.push(['Current role', text(t.fromRole) ?? '']);
  }
  return { act: r.act, note, change, done, details, expiresAt: r.expires_at.toISOString() };
}

/** Prove the requester's own passkey before returning any request detail; rotate the nonce for the completion ceremony. */
export async function proveAct(db: PrismaClient, a: ActAssertion) {
  if (!actConfirmationEnabled()) throw refuse();
  const verified = await verify(db, a, actProofChallenge(a.requestId, a.ceremonyId));
  const located = await request(db, a.requestId);
  if (!located || located.requester_id !== verified.ownerId) throw refuse();
  return db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'user', id: located.requester_id }], 'shared');
    const user = await tx.user.findUnique({ where: { id: located.requester_id }, select: { deletedAt: true } });
    if (!user || user.deletedAt) throw refuse();
    const proof = await decideCeremonyAssertion(tx, { ceremonyId: a.ceremonyId, browserNonceHash: a.browserNonceHash, purpose: 'ACT_CONFIRM_PROOF', verified });
    if (!proof || proof.ownerId !== located.requester_id) throw refuse();
    // A new successful proof retires this browser's earlier completion ceremony before returning any state.
    await tx.$executeRaw`UPDATE passkey_ceremonies SET consumed_at = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE purpose = 'ACT_CONFIRM' AND browser_nonce_hash = ${a.browserNonceHash} AND consumed_at IS NULL`;
    const current = await request(tx, located.id);
    if (!current) throw refuse();
    const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`;
    if (current.state !== 'open' || current.expires_at <= now) {
      return { outcome: 'ended' as const, state: current.state === 'open' ? 'expired' : current.state };
    }
    // The ceremony id is drawn first, because the challenge binds it (#7240).
    const nonce = randomBytes(32).toString('base64url'), ceremonyId = newCeremonyId(), challenge = actConfirmChallenge(current, ceremonyId);
    const ceremony = await createCeremony(tx, { purpose: 'ACT_CONFIRM', browserNonceHash: hash(nonce).toString('hex'), ttlSeconds: 600,
      challengeHash: hash(challenge).toString('hex'), id: ceremonyId });
    return { outcome: 'confirm' as const, nonce, ceremonyId: ceremony.id, challenge: challenge.toString('base64url'), rpId: passkeyRpId(),
      summary: await summarize(tx, current) };
  });
}

/** What the page shows once after a completion. Nothing here is stored: a second completion is refused. */
export type ActCompletionResult = { act: 'API_KEY_MINT'; rawKey: string } | { act: 'ACCOUNT_DELETE' } | { act: 'OWNER_GRANT'; invitationSlug?: string };

/**
 * Complete: verify the assertion over the request's own challenge outside any transaction, then run the act's door for the
 * requester with the completion in the context. The door judges every gate again and consumes the confirmation in its
 * transaction; any refusal leaves the request open and the ceremony unconsumed.
 */
export async function completeAct(db: PrismaClient, a: ActAssertion): Promise<ActCompletionResult> {
  if (!actConfirmationEnabled()) throw refuse();
  const located = await request(db, a.requestId);
  if (!located) throw refuse();
  // Over the challenge of the ceremony the assertion is presented with: one signed for another ceremony does not verify.
  const verified = await verify(db, a, actConfirmChallenge(located, a.ceremonyId));
  if (verified.ownerId !== located.requester_id) throw refuse();
  const user = await db.user.findUnique({ where: { id: located.requester_id }, select: { roles: true, deletedAt: true } });
  if (!user || user.deletedAt) throw refuse();
  const t = termsOf(located);
  const actConfirmation: ActConfirmationCompletion = { requestId: located.id, ceremonyId: a.ceremonyId, browserNonceHash: a.browserNonceHash, verified };
  // The requester's context as the door saw it at staging: the person, and the credential the request was staged under.
  const ctx = {
    db, userId: located.requester_id, roles: user.roles, actConfirmation,
    ...(t.credential?.apiKeyId ? { apiKeyId: t.credential.apiKeyId } : {}),
    ...(t.credential?.signInId ? { signInId: t.credential.signInId } : {}),
  } as AuthRequest & { actConfirmation: ActConfirmationCompletion };
  const arg = (v: unknown) => (v === null ? undefined : v);
  switch (t.door) {
    case 'createUserApiKey': {
      if (located.act !== 'API_KEY_MINT') throw refuse();
      const { rawKey } = await createUserApiKeyDoor(ctx, text(t.label));
      return { act: 'API_KEY_MINT', rawKey };
    }
    case 'deleteUser': {
      if (located.act !== 'ACCOUNT_DELETE' || typeof t.targetUserId !== 'string') throw refuse();
      await orgMutations.deleteUser(undefined, { userRef: t.targetUserId === located.requester_id ? null : t.targetUserId, reason: text(t.reason) }, ctx);
      return { act: 'ACCOUNT_DELETE' };
    }
    case 'addOrgMember':
    case 'updateOrgMember': {
      if (located.act !== 'OWNER_GRANT' || typeof t.organizationId !== 'string' || typeof t.userId !== 'string') throw refuse();
      await orgMutations[t.door](undefined, { orgRef: t.organizationId, userRef: t.userId, role: 'OWNER' }, ctx);
      return { act: 'OWNER_GRANT' };
    }
    case 'createUserInvitation': {
      if (located.act !== 'OWNER_GRANT' || typeof t.organizationId !== 'string') throw refuse();
      const invite = await orgMutations.createUserInvitation(undefined, {
        orgRef: t.organizationId, memberRole: 'OWNER',
        name: arg(t.name) as string | undefined, email: arg(t.email) as string | undefined, githubUsername: arg(t.githubUsername) as string | undefined,
        maxActivations: arg(t.maxActivations) as number | undefined, expiresInDays: arg(t.expiresInDays) as number | undefined,
      }, ctx);
      return { act: 'OWNER_GRANT', invitationSlug: invite.slug };
    }
    default:
      throw refuse();
  }
}
