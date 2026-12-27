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

/**
 * Whether a provider sign-in is as strong as a provider check (QAJX = as-email, QAJV = creating): it made the account,
 * or was connected after a sign-in that counts. The record decides. With no record ('unknown'), only the kind of
 * provider that made the account counts. One that does not count still signs in; it confirms no more than an emailed
 * link does.
 */
export function signInCounts(addedVia: string | undefined, provider: LinkProvider, identityProvider: string | null): boolean {
  if (addedVia === undefined || addedVia === 'unknown') return identityProvider === provider.toUpperCase();
  return addedVia === 'signup' || addedVia === 'provider_fresh_sign_in';
}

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

/**
 * For sign-ins that were there before rows were kept, on an account a merge is about to give an `identityProvider`: that
 * value says nothing about this account, so record them as `merge` (not strong), with no date. A row already there stays.
 */
export async function recordUndatedAsMerged(
  tx: Prisma.TransactionClient,
  userId: string,
  providers: readonly LinkProvider[],
): Promise<void> {
  for (const provider of providers) {
    await tx.$executeRaw`INSERT INTO provider_sign_in_records (user_id, provider, added_at, added_via)
      VALUES (${userId}, ${provider}, NULL, 'merge') ON CONFLICT (user_id, provider) DO NOTHING`;
  }
}

/** Drop the records of `providers` (all of the account's when not named). */
export async function forgetSignIns(
  tx: Prisma.TransactionClient,
  userId: string,
  providers: readonly LinkProvider[] = LINK_PROVIDERS,
): Promise<void> {
  await tx.providerSignInRecord.deleteMany({ where: { userId, provider: { in: [...providers] } } });
}

/** How a sign-in connected with this fresh sign-in came to the account. */
export async function connectedVia(
  tx: Prisma.TransactionClient,
  input: { userId: string; method: FreshSignInMethod },
): Promise<SignInVia> {
  if (input.method === 'email') return 'emailed_link';
  const { identityProvider } = await tx.user.findUniqueOrThrow({ where: { id: input.userId }, select: { identityProvider: true } });
  const helper = await tx.providerSignInRecord.findUnique({
    where: { userId_provider: { userId: input.userId, provider: input.method } },
    select: { addedVia: true },
  });
  if (!signInCounts(helper?.addedVia, input.method, identityProvider)) return 'helped';
  // With no record, the strength comes from identityProvider alone, and a past merge may have filled that in: the
  // account was a merge target of one with the same value, or of one that says nothing any more (erased). Such a sign-in
  // still confirms a change, but what is added with its help is stored for good, so it takes the stricter reading.
  if ((!helper || helper.addedVia === 'unknown') && await tx.userMerge.findFirst({
    where: { targetUserId: input.userId, source: { OR: [{ identityProvider }, { identityProvider: null }] } },
    select: { sourceUserId: true },
  })) return 'helped';
  return 'provider_fresh_sign_in';
}
