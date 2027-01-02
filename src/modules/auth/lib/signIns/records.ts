/**
 * amalit-server#9061 (hrn:node:hadronmemory.com:specs:cor:aut:030:01): when and how each provider sign-in came to an
 * account. Every path that connects, carries over or removes a provider id keeps these rows. A sign-in with no row is
 * one that was there before rows were kept: no date, and how it came is unknown.
 */
import type { Prisma, PrismaClient, User } from '../../../../generated/prisma/index.js';
import type { FreshSignInMethod } from '../passkeys/freshSignIn.js';
import { isStrongSignIn, SIGN_IN_PROVIDERS, type SignInProvider } from './strongSignIns.js';

/** The providers, in the order `mySignIns` lists them. */
export const LINK_PROVIDERS = SIGN_IN_PROVIDERS;
export type LinkProvider = SignInProvider;

export type SignInVia = 'signup' | 'provider_fresh_sign_in' | 'emailed_link' | 'merge' | 'email_match' | 'helped' | 'unknown';

/**
 * The user columns that removing `provider` clears: its id, and for GitHub the login too. The ONE rule for the person's own
 * disconnect (`disconnectSignIn`) and for support's removal taking effect (amalit-server#9907), so both remove the same thing.
 * Nothing else on the row: not the email address, not `identityProvider`, not another provider.
 */
export function clearedProviderColumns(provider: LinkProvider): Prisma.UserUpdateInput {
  return provider === 'apple' ? { appleId: null }
    : provider === 'google' ? { googleId: null }
      : { githubId: null, githubUsername: null };
}

/** Record that `provider` came to the account now, replacing what an earlier stay of the same provider left. */
export async function recordSignIn(
  tx: Prisma.TransactionClient,
  input: { userId: string; provider: LinkProvider; via: SignInVia },
): Promise<void> {
  // `clock_timestamp()`, not the transaction's start: the write follows the account's lock, so a connect that waited on a support
  // request's lock is dated after the request (#10153: a sign-in added after the request is not the one asked about).
  await tx.$executeRaw`INSERT INTO provider_sign_in_records (user_id, provider, added_via, added_at)
    VALUES (${input.userId}, ${input.provider}, ${input.via}, (clock_timestamp() AT TIME ZONE 'UTC'))
    ON CONFLICT (user_id, provider) DO UPDATE
      SET added_via = EXCLUDED.added_via, added_at = EXCLUDED.added_at`;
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

/**
 * Whether a past merge may have filled in the account's `identity_provider`: it was the target of one whose source had the
 * same value, or none any more (erased). The ONE reading, for `connectedVia` and for the passkey steps (#9067).
 */
export async function mergeMayHaveFilledIdentityProvider(
  tx: Prisma.TransactionClient | PrismaClient,
  userId: string,
  identityProvider: User['identityProvider'],
): Promise<boolean> {
  return (await tx.userMerge.findFirst({
    where: { targetUserId: userId, source: { OR: [{ identityProvider }, { identityProvider: null }] } },
    select: { sourceUserId: true },
  })) !== null;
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
  if (!isStrongSignIn(helper?.addedVia, input.method, identityProvider)) return 'helped';
  // With no record, the strength comes from identityProvider alone, and a past merge may have filled that in: the
  // account was a merge target of one with the same value, or of one that says nothing any more (erased). Such a sign-in
  // still confirms a change, but what is added with its help is stored for good, so it takes the stricter reading.
  if ((!helper || helper.addedVia === 'unknown') && await mergeMayHaveFilledIdentityProvider(tx, input.userId, identityProvider)) return 'helped';
  return 'provider_fresh_sign_in';
}
