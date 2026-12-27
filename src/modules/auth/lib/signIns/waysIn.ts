/**
 * amalit-server#9061: which providers an account has, and whether another way to sign in would remain without one of
 * them. {@link anotherWayIn} is the ONE predicate behind both what the read offers and what the removal allows.
 */
import type { Prisma, User } from '../../../../generated/prisma/index.js';
import { isEmailSenderConfigured } from '../../auth/email.js';
import { isSignInProviderConfigured } from '../../auth/signInProviders.js';
import { signingSurfacePolicy } from '../signing/surface.js';
import { LINK_PROVIDERS, signInCounts, type LinkProvider } from './records.js';

type ProviderColumns = Pick<User, 'appleId' | 'googleId' | 'githubId' | 'githubUsername' | 'email'>;

/** GitHub sign-in also matches an account by its username, so either column is a GitHub sign-in. */
const HAS: Record<LinkProvider, (u: ProviderColumns) => boolean> = {
  apple: (u) => u.appleId !== null,
  google: (u) => u.googleId !== null,
  github: (u) => u.githubId !== null || u.githubUsername !== null,
};

export function connectedProviders(user: ProviderColumns): LinkProvider[] {
  return LINK_PROVIDERS.filter((p) => HAS[p](user));
}

/**
 * The account's provider sign-ins that count (see `signInCounts`). While there is one, only one of these confirms a
 * connect or disconnect. With none, any fresh sign-in does, an emailed link included.
 */
export async function countingProviders(
  db: Prisma.TransactionClient,
  user: ProviderColumns & Pick<User, 'id' | 'identityProvider'>,
): Promise<LinkProvider[]> {
  const records = await db.providerSignInRecord.findMany({ where: { userId: user.id }, select: { provider: true, addedVia: true } });
  return connectedProviders(user).filter((p) =>
    signInCounts(records.find((r) => r.provider === p)?.addedVia, p, user.identityProvider));
}

/** An email address is a way in only where this server can send the link. */
export function emailIsAWayIn(user: ProviderColumns): boolean {
  return user.email !== null && isEmailSenderConfigured();
}

/**
 * Whether the account could still be signed in to without `removing`: another connected provider this deployment is
 * configured for, or an emailed link. A passkey does not count.
 */
export function anotherWayIn(user: ProviderColumns, removing: LinkProvider): boolean {
  return emailIsAWayIn(user)
    || connectedProviders(user).some((p) => p !== removing && isSignInProviderConfigured(p));
}

/** The providers that have a link leg. GitHub joins after amalit-server#9058. */
export const CONNECT_PROVIDERS = ['apple', 'google'] as const;

/**
 * The providers this server can connect now: configured, and with the fresh sign-in served (the passkey-registration
 * switch until amalit-server#9063 changes that). The one list behind `mySignIns.connectable` and `serverInfo`.
 */
export function connectableProviders(): Array<(typeof CONNECT_PROVIDERS)[number]> {
  if (!signingSurfacePolicy().registration) return [];
  return CONNECT_PROVIDERS.filter((p) => isSignInProviderConfigured(p));
}
