/**
 * amalit-server#8931 (S7, plan A6, D-2026-12-25-003): issue a link that takes the person's account to another server. The token is
 * signed with this server's first key, lives 300 seconds, carries the registry's receipt, the chain of hops and ONE proof of the same
 * person (only a digest of it), and is accepted once by the server it names. The link is a bearer credential: it is returned, never
 * stored and never logged, and nothing is sent to the registry (the registry is not told which servers a person uses).
 */
import { createPrivateKey } from 'node:crypto';
import { buildLink, RegistryClientError, type DirectoryServer } from '@amalit/registry-client';
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { CopiesStale } from './directoryCopy.js';
import { appleTeam, linkContext, type LinkProofMethod, type LinkUnavailableReason } from './linkOptions.js';

/** The link could not be issued for a reason {@link linkContext} names (`ISLAND`, `REGISTRY_CLAIM_OPEN`, `ACCOUNT_SUSPENDED`). */
export class LinkNotAvailable extends GraphQLError {
  constructor(reason: Exclude<LinkUnavailableReason, 'COPIES_STALE'>) {
    super(`An account link cannot be issued now (${reason}).`, { extensions: { code: reason } });
  }
}

/** The target is not a `joined` server of the directory copy, or is this one. One answer for every cause: nothing says which servers exist. */
export class LinkTargetUnknown extends GraphQLError {
  constructor() {
    super('That server is not one an account can be linked to.', { extensions: { code: 'LINK_TARGET_UNKNOWN' } });
  }
}

export interface IssuedLink {
  url: string;
  expiresAt: Date;
}

/** A server address in the one form two spellings of it share: the lower-case host, the path with no trailing slash. Null when it is no address. */
export function normalizeServerUrl(typed: string): string | null {
  const text = typed.trim();
  if (text === '') return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** The directory entry a typed server names: by `id`, or by `url` once both are normalized. Only `joined` ones, never this server. */
function resolveTarget(servers: readonly DirectoryServer[], typed: string, selfId: string): DirectoryServer | null {
  const asUrl = normalizeServerUrl(typed);
  return servers.find((s) => s.state === 'joined' && s.id !== selfId && (s.id === typed.trim() || (asUrl !== null && normalizeServerUrl(s.url) === asUrl))) ?? null;
}

/** The proof's value as the receiving server computes it too: the provider's account id as a string, or the address trimmed and lower-cased. */
function proofValue(user: { googleId: string | null; githubId: number | null; appleId: string | null; email: string | null }, proof: LinkProofMethod): string {
  const value = proof === 'google' ? user.googleId : proof === 'github' ? (user.githubId === null ? null : String(user.githubId))
    : proof === 'apple' ? user.appleId : user.email?.trim().toLowerCase() ?? null;
  if (!value) throw badProof();
  return value;
}

const badProof = () => new GraphQLError('That sign-in is not one this account can be linked by.', { extensions: { code: 'BAD_USER_INPUT' } });

export async function issueLink(db: PrismaClient, input: { userId: string; targetServer: string; proof: LinkProofMethod }): Promise<IssuedLink> {
  // The rule for a writer of a link target (#9595, header of registrySourceUnlinked.ts): the account's identity id is required, and the
  // account row is locked FOR UPDATE in the same transaction before the write, so a merge that holds the account locks either sees
  // this row or makes the writer judge the account again. Every judgement (suspension, open claim, the proofs, the directory age) is
  // made AFTER the lock, on the transaction's own reads, so a change committed before the lock is seen. The link is built inside it:
  // a link that cannot be built leaves no row.
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${input.userId} FOR UPDATE`;
    const read = await linkContext(tx, input.userId);
    if (!read.options.available) {
      if (read.options.reason === 'COPIES_STALE') throw new CopiesStale();
      throw new LinkNotAvailable(read.options.reason as Exclude<LinkUnavailableReason, 'COPIES_STALE'>);
    }
    const { options, directory, config, user, receipt } = read;
    if (!user.identityId) throw new LinkNotAvailable('REGISTRY_CLAIM_OPEN');
    if (!options.proofs.includes(input.proof)) throw badProof();
    const target = resolveTarget(directory.servers, input.targetServer, config.serverId);
    const targetUrl = target ? normalizeServerUrl(target.url) : null;
    if (!target || !targetUrl) throw new LinkTargetUnknown();
    const key = config.keys[0]!;
    const team = input.proof === 'apple' ? appleTeam() : undefined;
    let built: { token: string; exp: number };
    try {
      built = await buildLink({
        issuer: config.serverId,
        kid: key.kid,
        privateKey: createPrivateKey({ key: key.privateJwk, format: 'jwk' }),
        audience: target.id,
        receipt: receipt.receipt,
        earlierHops: Array.isArray(receipt.hops) ? (receipt.hops as string[]) : [],
        proof: { m: input.proof, value: proofValue(user, input.proof), ...(team ? { team } : {}) },
      });
    } catch (error) {
      // The client's own refusal (`LINK_INPUT_INVALID`: a receipt that is not a user's, too many hops) carries no secret and is documented
      // as this field's refusal; anything else passes.
      if (error instanceof RegistryClientError) throw new GraphQLError('A link could not be built for this account.', { extensions: { code: error.code } });
      throw error;
    }
    await tx.registryLinkTarget.upsert({
      where: { userId_serverId: { userId: input.userId, serverId: target.id } },
      create: { userId: input.userId, serverId: target.id },
      update: {},
    });
    return { url: `${targetUrl}/auth/link#${built.token}`, expiresAt: new Date(built.exp * 1000) };
  });
}
