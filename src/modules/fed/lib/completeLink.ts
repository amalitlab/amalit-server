/**
 * amalit-server#8933 (S8b, item 3; plan A6, D-2026-12-25-003 and -007 as amended, QAIK, QAIL, QAIV): the second half of accepting a
 * link. After S8a's eight checks passed, the person confirmed and signed in at the provider the link's `bind` names (the proof-only
 * leg, `auth`'s `linkProof.ts`), the page posts the link and its ceremony secret here. In ONE transaction:
 *
 * 1. The account that holds the link's identity id, if any, is locked, then the pending row (`FOR UPDATE`, in the order S8a writes
 *    them, #9595 rule 2). A row that is flagged (a change for the id arrived since the prefix query) refuses.
 * 2. The proof: the claimed proof result must be the provider `bind.m` names, and `bindDigest({ jti, m, value })` must equal `bind.d`
 *    (`matchesBind`, with this server's own Apple team for `apple`).
 * 3. No account has the id: it is created with the receipt's id and handle and the proven sign-in attached; its principal is minted
 *    with no registry claim (the holder holds the name), or a principal released by a DELETION is taken over, its reason cleared; the
 *    receipt and the hops are stored. A proven sign-in that another account here holds refuses: no merging.
 * 4. The id has an account: the proven sign-in must be one already attached to it. Then only the stored receipt and chain are replaced,
 *    and a handle renamed at the holder is taken locally, but only from a link straight from the holder (one hop), so an older
 *    receipt never renames the account backwards (gate condition 1). Not attached: refused, and the attempt is recorded (below).
 *
 * The pending row ends with every outcome decided after it was found: the link is used up. A refused attempt on an existing account is
 * recorded in `registry_refused_links` AFTER the transaction, on the plain client, with what S13 needs to act on it (gate condition 2,
 * F5 option 1: the receipt, the chain and the proven sign-in), for {@link REFUSED_LINK_KEEP_DAYS} days.
 *
 * No session is issued here or by the route (Xan's ruling on question 1, #8933 8297413599): a session handed from this page to the
 * portal could not be bound to the portal's browser (#504). The person signs in as usual with the proven sign-in, which is attached.
 * It makes no registry call at all (D-003).
 */
import { timingSafeEqual } from 'node:crypto';
import { bindClaimSchema, linkClaimsSchema, matchesBind, receiptClaimsSchema, type BindMethod } from '@amalit/registry-client';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { claimLinkProof, type LinkProofProvider } from '../../auth/lib/registry/linkProof.js';
import { RootNameTakenError } from '../../auth/lib/principal/mintPrincipal.js';
import { createLinkedUserInTx, LinkedHandleTaken, signInHolderWhere, type LinkedSignIn } from '../../auth/lib/user/createLinkedUser.js';
import { renameUserHandleInTx } from '../../auth/lib/user/renameUserHandle.js';
import { MAX_LINK_TOKEN_LENGTH, sha256Hex } from './acceptLinkStart.js';
import { appleTeam } from './linkOptions.js';
import { deleteReceipt, storeReceipt } from './receiptStore.js';

/**
 * The codes a person's browser may see. **Choice (not in the plan).** `LINK_REFUSED` for every refusal that says nothing about an
 * account: a wrong secret, an expired or flagged link, the email proof (S8c), and an existing account the proven sign-in is not
 * attached to (the person is told to sign in as usual or ask the admin).
 */
export type CompleteLinkCode = 'LINK_REFUSED' | 'LINK_PROOF_FAILED' | 'LINK_SIGN_IN_IN_USE' | 'LINK_HANDLE_TAKEN_HERE';

export class CompleteLinkRefused extends Error {
  constructor(readonly code: CompleteLinkCode) {
    super(`The link was refused (${code}).`);
    this.name = 'CompleteLinkRefused';
  }
}

export interface CompletedLink {
  /**
   * `created`: a new account. `updated`: the stored receipt and chain were replaced (and the handle renamed, from the holder).
   * `unchanged`: the receipt names another handle than the account has, and the link did not come straight from the holder, so
   * nothing changed (gate condition 1).
   */
  result: 'created' | 'updated' | 'unchanged';
  userId: string;
  /** The proven sign-in's provider: the one the person signs in with next. */
  provider: LinkProofProvider;
}

/** How long a refused attempt keeps the receipt, the chain and the proven sign-in for S13. **Choice (not in the plan).** */
export const REFUSED_LINK_KEEP_DAYS = 30;

const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The proven sign-in as `auth` attaches it; null for a GitHub id that is not one (`users.github_id` is an `Int`). */
function linkedSignIn(provider: LinkProofProvider, accountId: string): LinkedSignIn | null {
  if (provider !== 'github') return { provider, accountId };
  return /^[1-9][0-9]{0,9}$/.test(accountId) && Number(accountId) <= 2_147_483_647 ? { provider, githubId: Number(accountId) } : null;
}

interface LinkParts {
  jti: string;
  exp: number;
  iss: string;
  receipt: string;
  hops: string[];
  bind: { m: BindMethod; d: string; team?: string };
  sub: string;
  name: string;
  holderServer: string;
}

function payloadOf(compact: string): unknown {
  return JSON.parse(Buffer.from(compact.split('.')[1]!, 'base64url').toString('utf8'));
}

/**
 * The link's parts, read without verifying again: the token is the one S8a verified, which the caller proves by the stored
 * `link_hash` matching its SHA-256 before any part is used. Null for anything that does not parse.
 */
function readLinkParts(token: string): LinkParts | null {
  if (token.length > MAX_LINK_TOKEN_LENGTH || !COMPACT.test(token)) return null;
  try {
    const link = linkClaimsSchema.safeParse(payloadOf(token));
    if (!link.success || !COMPACT.test(link.data.receipt)) return null;
    const bind = bindClaimSchema.safeParse(link.data.bind);
    const receipt = receiptClaimsSchema.safeParse(payloadOf(link.data.receipt));
    if (!bind.success || !receipt.success || receipt.data.kind !== 'user') return null;
    return {
      jti: link.data.jti, exp: link.data.exp, iss: link.data.iss, receipt: link.data.receipt, hops: link.data.hops,
      bind: bind.data, sub: receipt.data.sub, name: receipt.data.name, holderServer: receipt.data.holder.server,
    };
  } catch {
    return null;
  }
}

function sameDigest(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

interface RefusedAttempt {
  identityId: string;
  existingUserId: string;
  issuerServer: string;
  hopCount: number;
  proofMethod: string;
  receipt: string;
  hops: string[];
  proofAccountId: string;
}

/** What the transaction decided: an outcome, or a refusal that still ends the link (its pending row is deleted in the same commit). */
type Decision = { done: CompletedLink } | { refused: CompleteLinkCode; attempt?: RefusedAttempt };

/**
 * `POST /auth/link/complete`. Throws {@link CompleteLinkRefused}; any other error is this server's own fault and rolls the whole
 * transaction back (the link stays pending until it expires, and the proof result with it).
 */
export async function completeLink(
  db: PrismaClient,
  input: { link: unknown; ceremony: unknown },
): Promise<CompletedLink> {
  // The island rule: the routes refuse, and nothing is read.
  if (!activeRegistryConfig()) throw new CompleteLinkRefused('LINK_REFUSED');
  const { link, ceremony } = input;
  if (typeof link !== 'string' || typeof ceremony !== 'string' || ceremony.length === 0 || ceremony.length > 128) {
    throw new CompleteLinkRefused('LINK_REFUSED');
  }
  const parts = readLinkParts(link);
  if (!parts) throw new CompleteLinkRefused('LINK_REFUSED');
  const ceremonyHash = sha256Hex(ceremony);

  const decision = await db.$transaction(async (tx): Promise<Decision> => {
    type PendingRow = { identity_id: string; link_hash: string; ceremony_hash: string; expires_at: Date; flagged_at: Date | null; proof_method: string };
    const pending = (lock: boolean) => (lock
      ? tx.$queryRaw<PendingRow[]>`SELECT identity_id, link_hash, ceremony_hash, expires_at, flagged_at, proof_method
          FROM registry_pending_links WHERE jti = ${parts.jti} FOR UPDATE`
      : tx.$queryRaw<PendingRow[]>`SELECT identity_id, link_hash, ceremony_hash, expires_at, flagged_at, proof_method
          FROM registry_pending_links WHERE jti = ${parts.jti}`);
    // A wrong secret or link leaves the row alone: it is someone else's ceremony, or none.
    const matches = (r: PendingRow | undefined): r is PendingRow => !!r && r.identity_id === parts.sub
      && sameDigest(r.link_hash, sha256Hex(link)) && sameDigest(r.ceremony_hash, ceremonyHash);
    // 0. The link and the ceremony are checked before any lock: an unverified token body takes no lock on anyone's row (#10110
    // SECOND F2).
    if (!matches((await pending(false))[0])) throw new CompleteLinkRefused('LINK_REFUSED');
    // 1. One complete per identity at a time: with no account yet there is no users row to lock, and two links of one person (two
    // starts) would both create it (#10110 SECOND F3, BLIND F3). Then the account that holds the id, then the pending row, the order
    // S8a takes them in (#9595 rule 2), re-read under the lock.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'fed.completeLink:' + parts.sub}, 0))`;
    await tx.$queryRaw`SELECT id FROM users WHERE identity_id = ${parts.sub} FOR UPDATE`;
    const row = (await pending(true))[0];
    if (!matches(row)) throw new CompleteLinkRefused('LINK_REFUSED');
    const end = async (refused: CompleteLinkCode, attempt?: RefusedAttempt): Promise<Decision> => {
      await tx.registryPendingLink.delete({ where: { jti: parts.jti } });
      await claimLinkProof(tx, ceremonyHash);
      return attempt ? { refused, attempt } : { refused };
    };
    // Everything happens before the link's `exp` (and the pending row's own end, at most 300 seconds after the start).
    const now = Date.now();
    if (now >= parts.exp * 1000 || row.expires_at.getTime() <= now) return end('LINK_REFUSED');
    // Suspended meanwhile: a change for the id arrived between the prefix query and now.
    if (row.flagged_at !== null) return end('LINK_REFUSED');
    // The email proof is S8c's (#8934): this slice refuses it.
    if (parts.bind.m === 'email' || row.proof_method === 'email') return end('LINK_REFUSED');

    // 2. The proof.
    const proof = await claimLinkProof(tx, ceremonyHash);
    const provider = parts.bind.m as LinkProofProvider;
    const team = provider === 'apple' ? appleTeam() : undefined;
    if (!proof || proof.provider !== provider
      || !matchesBind({ jti: parts.jti, bind: parts.bind }, { m: provider, value: proof.accountId, ...(team ? { team } : {}) })) {
      await tx.registryPendingLink.delete({ where: { jti: parts.jti } });
      return { refused: 'LINK_PROOF_FAILED' };
    }
    const signIn = linkedSignIn(provider, proof.accountId);
    if (!signIn) {
      await tx.registryPendingLink.delete({ where: { jti: parts.jti } });
      return { refused: 'LINK_PROOF_FAILED' };
    }

    // 3. The account with this id.
    const existing = await tx.user.findFirst({
      where: { identityId: parts.sub },
      select: { id: true, handle: true, principalId: true, googleId: true, githubId: true, appleId: true, deletedAt: true },
    });

    if (existing) {
      // 5. Never a sign-in: the proven one must already be attached to this account.
      const attached = existing.deletedAt === null && (
        (provider === 'google' && existing.googleId === proof.accountId)
        || (provider === 'apple' && existing.appleId === proof.accountId)
        || (provider === 'github' && existing.githubId !== null && String(existing.githubId) === proof.accountId));
      if (!attached) {
        await tx.registryPendingLink.delete({ where: { jti: parts.jti } });
        return {
          refused: 'LINK_REFUSED',
          attempt: {
            identityId: parts.sub, existingUserId: existing.id, issuerServer: parts.iss, hopCount: parts.hops.length,
            proofMethod: provider, receipt: parts.receipt, hops: parts.hops, proofAccountId: proof.accountId,
          },
        };
      }
      let principalId = existing.principalId;
      if (parts.name !== existing.handle) {
        // Gate condition 1: a handle the receipt names differently is taken only from a link straight from the holder. A receipt has
        // no issue time, so a link through another server may carry an older name (plan B11); it then changes nothing.
        const straightFromHolder = parts.hops.length === 1 && parts.iss === parts.holderServer;
        if (!straightFromHolder) {
          log.info({ event: 'fed.link.rename_not_taken', issuer: parts.iss, hops: parts.hops.length });
          await tx.registryPendingLink.delete({ where: { jti: parts.jti } });
          return { done: { result: 'unchanged', userId: existing.id, provider } };
        }
        try {
          // The local half of a rename, with no registry call: the holder made the rename (D-008 untouched, Victor's FIT).
          const renamed = await renameUserHandleInTx(tx, {
            userId: existing.id, oldHandle: existing.handle, oldPrincipalId: existing.principalId, newHandle: parts.name,
          });
          principalId = renamed.newPrincipalId;
        } catch (error) {
          // The name is held here. It may come from a unique violation, which aborts the transaction: nothing more may run in it, so
          // the refusal is thrown and the whole transaction rolls back; the link stays pending until it expires (#10110 SECOND F1).
          if (error instanceof RootNameTakenError) throw new CompleteLinkRefused('LINK_HANDLE_TAKEN_HERE');
          throw error;
        }
        // The receipt belonged to the old name's principal; the new one gets it below.
        if (existing.principalId) await deleteReceipt(tx, existing.principalId);
      }
      if (principalId) {
        await storeReceipt(tx, { principalId, receipt: parts.receipt, hops: parts.hops, holderServer: parts.holderServer });
      }
      await tx.registryPendingLink.delete({ where: { jti: parts.jti } });
      return { done: { result: 'updated', userId: existing.id, provider } };
    }

    // 4. No account has the id: create it. A proven sign-in that another account here holds refuses (no merging). Any row counts,
    // a deleted one too: its column is unique, and its sign-in is not this person's to take.
    if (await tx.user.findFirst({ where: signInHolderWhere(signIn), select: { id: true } })) return end('LINK_SIGN_IN_IN_USE');

    let created: { userId: string; principalId: string };
    try {
      created = await createLinkedUserInTx(tx, { handle: parts.name, identityId: parts.sub, signIn });
    } catch (error) {
      // The name is held, or released for a reason that never gives it back. Thrown, so the whole transaction rolls back, the
      // principal taken over with it; the link stays pending until it expires (its row cannot be deleted in a rolled-back transaction).
      if (error instanceof LinkedHandleTaken) throw new CompleteLinkRefused('LINK_HANDLE_TAKEN_HERE');
      throw error;
    }
    const { userId, principalId } = created;
    await storeReceipt(tx, { principalId, receipt: parts.receipt, hops: parts.hops, holderServer: parts.holderServer });
    await tx.registryPendingLink.delete({ where: { jti: parts.jti } });
    return { done: { result: 'created', userId, provider } };
  });

  if ('done' in decision) return decision.done;
  if (decision.attempt) {
    // A separate statement on the plain client, after the transaction: the record outlives any rollback of the link's own work.
    const a = decision.attempt;
    try {
      await db.registryRefusedLink.create({
        data: {
          identityId: a.identityId, existingUserId: a.existingUserId, issuerServer: a.issuerServer, hopCount: a.hopCount,
          proofMethod: a.proofMethod, receipt: a.receipt, hops: a.hops, proofAccountId: a.proofAccountId,
          expiresAt: new Date(Date.now() + REFUSED_LINK_KEEP_DAYS * 24 * 60 * 60 * 1000),
        },
      });
    } catch (error) {
      log.error({ event: 'fed.link.refused_record_failed', error: error instanceof Error ? error.name : 'unknown' });
    }
    // The admin's line, with no value of the sign-in (S13's page shows only its kind).
    log.warn({ event: 'fed.link.refused_existing_account', issuer: a.issuerServer, proof: a.proofMethod });
  }
  throw new CompleteLinkRefused(decision.refused);
}
