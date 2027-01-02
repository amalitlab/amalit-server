/**
 * amalit-server#8931 (S7, plan A6): what a person may do about taking their account to another server, read from this server's own
 * tables. No registry call (D-2026-12-25-003: the registry is never told which servers a person uses).
 *
 * The reason codes are a list that grows (S14 added `RECEIPT_REPLACED`), so a client reads an unknown one as "not available".
 */
import type { Directory, DirectoryServer } from '@amalit/registry-client';
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { isSuspendedHere } from '../../auth/lib/registry/credentialSuspension.js';
import { activeRegistryConfig, type RegistryConfig } from '../../../shared/lib/registryConfig.js';
import { CopiesStale, directoryCopy } from './directoryCopy.js';
import { readReceipt, receiptKid } from './receiptStore.js';
import { hasOpenClaim } from './rootClaims.js';

/** The directory copy a link may be issued on: 60 minutes (D-2026-12-25-003). Older, or none: `COPIES_STALE`. */
export const LINK_COPY_MAX_AGE_SECONDS = 60 * 60;

export type LinkProofMethod = 'google' | 'github' | 'apple' | 'email';
export type LinkUnavailableReason = 'ISLAND' | 'REGISTRY_CLAIM_OPEN' | 'ACCOUNT_SUSPENDED' | 'COPIES_STALE' | 'RECEIPT_REPLACED';

export interface LinkOptions {
  available: boolean;
  /** Set exactly when `available` is false. Open to additions. */
  reason?: LinkUnavailableReason;
  /** Every `joined` server of the directory copy but this one, in the copy's order (by id). */
  servers: Array<{ id: string; url: string }>;
  proofs: LinkProofMethod[];
}

/** This server's Apple developer team (src/modules/auth/auth/apple.ts), or undefined: a link names it so the receiving server can hold it to its own. */
export const appleTeam = (): string | undefined => process.env.APPLE_TEAM_ID?.trim() || undefined;

const UNAVAILABLE = (reason: LinkUnavailableReason): LinkOptions & { available: false } => ({ available: false, reason, servers: [], proofs: [] });

type Reader = PrismaClient | Prisma.TransactionClient;

/** What {@link linkContext} read, for `issueLink` to use without reading it twice: unavailable, or available with everything it read. */
export type LinkContext =
  | { ok: false; options: LinkOptions & { available: false } }
  | {
    ok: true;
    options: LinkOptions & { available: true };
    directory: Directory;
    config: RegistryConfig;
    user: { principalId: string; identityId: string | null; googleId: string | null; githubId: number | null; appleId: string | null; email: string | null };
    receipt: { receipt: string; hops: unknown };
  };

/**
 * The options and what they were read from. `available` is false, with its reason, for: an island (`ISLAND`, judged first and with no
 * read); an account with no stored receipt or with a claim still open (`REGISTRY_CLAIM_OPEN`: nothing is linked while the name is
 * unsettled); a suspended account (`ACCOUNT_SUSPENDED`); a directory copy older than 60 minutes or none (`COPIES_STALE`); a receipt whose
 * registry key the copy no longer shows as `current` or `verify_only` (`RECEIPT_REPLACED`, #8938: after a reissue the chain is ended).
 */
export async function linkContext(db: Reader, userId: string): Promise<LinkContext> {
  const config = activeRegistryConfig();
  if (!config) return { ok: false as const, options: UNAVAILABLE('ISLAND') };
  const user = await db.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { principalId: true, identityId: true, googleId: true, githubId: true, appleId: true, email: true, emailCodeVerifiedAt: true, registrySuspendedAt: true, localSuspendedAt: true },
  });
  if (!user) throw new GraphQLError('Sign in to read this.', { extensions: { code: 'UNAUTHENTICATED' } });
  if (isSuspendedHere(user)) return { ok: false as const, options: UNAVAILABLE('ACCOUNT_SUSPENDED') };
  const receipt = user.principalId ? await readReceipt(db, user.principalId) : null;
  if (!receipt || (user.principalId && await hasOpenClaim(db, user.principalId))) return { ok: false as const, options: UNAVAILABLE('REGISTRY_CLAIM_OPEN') };
  let directory: Directory;
  try {
    directory = await directoryCopy(db, LINK_COPY_MAX_AGE_SECONDS);
  } catch (error) {
    if (error instanceof CopiesStale) return { ok: false as const, options: UNAVAILABLE('COPIES_STALE') };
    throw error;
  }
  const kid = receiptKid(receipt.receipt);
  const keyState = directory.registryKeys.find((key) => key.kid === kid)?.state;
  if (keyState !== 'current' && keyState !== 'verify_only') return { ok: false as const, options: UNAVAILABLE('RECEIPT_REPLACED') };
  const proofs: LinkProofMethod[] = [];
  if (user.googleId) proofs.push('google');
  if (user.githubId !== null) proofs.push('github');
  if (user.appleId && appleTeam()) proofs.push('apple');
  // Only an address this server mailed a code to and saw confirmed: one that Google or Apple supplied proves nothing at this server.
  if (user.email && user.emailCodeVerifiedAt) proofs.push('email');
  const servers = directory.servers.filter((s: DirectoryServer) => s.state === 'joined' && s.id !== config.serverId).map((s) => ({ id: s.id, url: s.url }));
  return { ok: true as const, options: { available: true as const, servers, proofs }, directory, config, user: { ...user, principalId: user.principalId! }, receipt };
}

/** The options alone. See {@link linkContext}. */
export async function linkOptions(db: Reader, userId: string): Promise<LinkOptions> {
  return (await linkContext(db, userId)).options;
}
