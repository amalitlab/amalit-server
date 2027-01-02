/**
 * amalit-server#8933 (S8b, item 1; plan A6, D-2026-12-25-003): the proof-only provider leg of accepting a link. After S8a's checks
 * passed and the person confirmed, the link page sends the browser to the provider the link's `bind.m` names. The provider's ordinary
 * callback sees a state that carries `linkProofHash` and hands off here, BEFORE any user is resolved: this records who signed in at
 * the provider, for five minutes, and sends the browser back to the link page. `fed`'s `completeLink` then claims the result and
 * compares it with the link's `bind`.
 *
 * It never looks a user up, never links a sign-in to an account, never creates one, and mints no session: the resolvers that attach a
 * sign-in by verified email (`resolveGoogleUser`, `resolveAppleUser`) and the GitHub upsert are never reached. A provider may sign
 * the person in silently with whatever account the browser holds; the wrong account simply fails `bind.d` in `completeLink`.
 *
 * The result is keyed by the SHA-256 of the link ceremony's secret, which only the link page's browser holds; nothing else about the
 * link is kept here. Apple's callback is a cross-site POST, so no cookie of this site arrives with it: the context travels in
 * `pending_login_states`, as for every other leg.
 */
import type { Response } from 'express';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { buildAppleAuthUrl } from '../../auth/apple.js';
import { buildAuthUrl } from '../../auth/github.js';
import { buildGoogleAuthUrl } from '../../auth/google.js';
import { createPendingLoginState } from '../../auth/pendingLoginState.js';
import { mintProviderNonce } from '../../auth/providerNonce.js';
import { isSignInProviderConfigured } from '../../auth/signInProviders.js';
import { randomBytes } from 'node:crypto';

export type LinkProofProvider = 'google' | 'github' | 'apple';

/** How long a proof result waits for `completeLink` (the issue's five minutes). */
export const LINK_PROOF_RESULT_TTL_MS = 5 * 60 * 1000;

/**
 * Where the browser goes after the leg: the link page, which reads its token from `sessionStorage` and completes. `fed`'s
 * `LINK_PAGE_PATH`; written out here because `auth` may not import `fed`.
 */
export const LINK_PROOF_RESUME_PATH = '/auth/link?resume=1';

const HEX64 = /^[0-9a-f]{64}$/;

/** The proof result could not be started: the provider is not configured here, or the hash is not one. */
export class LinkProofUnavailable extends Error {
  constructor() {
    super('The proof-only sign-in leg cannot start.');
    this.name = 'LinkProofUnavailable';
  }
}

/**
 * Where to send the browser: the provider's authorize address for a proof-only leg. Writes a pending login state carrying
 * `linkProofHash` and no `return_to` or `client_state` (the database refuses them together). Sweeps expired proof results on the way,
 * as `createPendingLoginState` sweeps expired states; `fed`'s registry-row sweep runs {@link sweepExpiredLinkProofs} as well.
 */
export async function startLinkProofLeg(input: { provider: LinkProofProvider; ceremonyHash: string }): Promise<{ redirect: string }> {
  if (!HEX64.test(input.ceremonyHash) || !isSignInProviderConfigured(input.provider)) throw new LinkProofUnavailable();
  await sweepExpiredLinkProofs();
  const state = randomBytes(16).toString('hex');
  if (input.provider === 'github') {
    await createPendingLoginState(state, { provider: 'github', data: { redirect: '/', linkProofHash: input.ceremonyHash } });
    return { redirect: buildAuthUrl(state) };
  }
  // Google and Apple get an OIDC nonce on this leg too (#2204): the ID token is bound to this attempt.
  const { nonce, nonceHash } = mintProviderNonce();
  await createPendingLoginState(state, {
    provider: input.provider,
    data: { redirect: '/', linkProofHash: input.ceremonyHash, providerNonceHash: nonceHash },
  });
  return { redirect: input.provider === 'google' ? buildGoogleAuthUrl(state, nonce) : buildAppleAuthUrl(state, nonce) };
}

/**
 * In a provider callback, for a state that carries `linkProofHash`: records who signed in at the provider and redirects back to the
 * link page (303, `no-store`). Never looks up, links or creates a user, and mints no session. `provider` is the callback that ran,
 * never request input; `accountId` is the id from the provider's verified answer (GitHub's numeric id as a decimal string).
 * A second leg of the same ceremony replaces the first one's result.
 */
export async function completeLinkProofLeg(
  res: Response,
  input: { provider: LinkProofProvider; linkProofHash: string; accountId: string },
): Promise<void> {
  const expiresAt = new Date(Date.now() + LINK_PROOF_RESULT_TTL_MS);
  await db.linkProofResult.upsert({
    where: { ceremonyHash: input.linkProofHash },
    create: { ceremonyHash: input.linkProofHash, provider: input.provider, accountId: input.accountId, expiresAt },
    update: { provider: input.provider, accountId: input.accountId, expiresAt },
  });
  res.status(303).set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).location(LINK_PROOF_RESUME_PATH).end();
}

/**
 * Deletes every proof result past its five minutes: an abandoned leg keeps a provider account id no longer than until the next sweep
 * (#10110 BLIND F1, LOCAL F3). Returns how many it deleted.
 */
export async function sweepExpiredLinkProofs(client: Pick<PrismaClient, 'linkProofResult'> = db): Promise<number> {
  return (await client.linkProofResult.deleteMany({ where: { expiresAt: { lt: new Date() } } })).count;
}

/**
 * Returns and deletes the proof result of a ceremony, in the caller's transaction. Single use: the delete is the claim. An expired
 * result is deleted too and answers null.
 */
export async function claimLinkProof(
  tx: Prisma.TransactionClient,
  ceremonyHash: string,
): Promise<{ provider: string; accountId: string } | null> {
  const rows = await tx.$queryRaw<{ provider: string; account_id: string; expires_at: Date }[]>`
    DELETE FROM link_proof_results WHERE ceremony_hash = ${ceremonyHash}
    RETURNING provider, account_id, expires_at`;
  const row = rows[0];
  if (!row || row.expires_at.getTime() <= Date.now()) return null;
  return { provider: row.provider, accountId: row.account_id };
}
