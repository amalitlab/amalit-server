/**
 * amalit-server#9061 (hrn:node:hadronmemory.com:specs:cor:aut:030:01): when and how each provider sign-in came to an
 * account. Every path that connects, carries over or removes a provider id keeps these rows. A sign-in with no row is
 * one that was there before rows were kept: no date, and how it came is unknown.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { FreshSignInMethod } from '../passkeys/freshSignIn.js';

/** The providers, in the order `mySignIns` lists them. */
export const LINK_PROVIDERS = ['apple', 'google', 'github'] as const;
export type LinkProvider = (typeof LINK_PROVIDERS)[number];

export type SignInVia = 'signup' | 'provider_fresh_sign_in' | 'emailed_link' | 'merge' | 'email_match' | 'helped' | 'unknown';

/** A sign-in added with the help of one of these is itself recorded as helped. */
const PASSES_ON: ReadonlySet<string> = new Set<SignInVia>(['emailed_link', 'merge', 'email_match', 'helped']);

/** Record that `provider` came to the account now, replacing what an earlier stay of the same provider left. */
export async function recordSignIn(
  tx: Prisma.TransactionClient,
  input: { userId: string; provider: LinkProvider; via: SignInVia },
): Promise<void> {
  await tx.$executeRaw`INSERT INTO provider_sign_in_records (user_id, provider, added_via)
    VALUES (${input.userId}, ${input.provider}, ${input.via})
    ON CONFLICT (user_id, provider) DO UPDATE
      SET added_via = EXCLUDED.added_via, added_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
}

/** Drop the records of `providers` (all of the account's when not named). */
export async function forgetSignIns(
  tx: Prisma.TransactionClient,
  userId: string,
  providers: readonly LinkProvider[] = LINK_PROVIDERS,
): Promise<void> {
  await tx.providerSignInRecord.deleteMany({ where: { userId, provider: { in: [...providers] } } });
}

/**
 * How a sign-in connected with this fresh sign-in came to the account. When the helping provider has no record, or one
 * that says 'unknown', nobody knows whether it was one of the kinds that are passed on, so the answer is 'unknown'.
 */
export async function connectedVia(
  tx: Prisma.TransactionClient,
  input: { userId: string; method: FreshSignInMethod },
): Promise<SignInVia> {
  if (input.method === 'email') return 'emailed_link';
  const helper = await tx.providerSignInRecord.findUnique({
    where: { userId_provider: { userId: input.userId, provider: input.method } },
    select: { addedVia: true },
  });
  if (!helper || helper.addedVia === 'unknown') return 'unknown';
  return PASSES_ON.has(helper.addedVia) ? 'helped' : 'provider_fresh_sign_in';
}
