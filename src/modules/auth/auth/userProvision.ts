/**
 * First-contact user provisioning for the sign-in callbacks (#442).
 *
 * Both helpers take an ALREADY-VERIFIED identity (a consumed magic-link email,
 * a GitHub profile fetched with the callback's own token) and nothing else:
 * the verification, account-linking and credential-publication steps stay in
 * the callers and are not reachable from here.
 *
 * Why a retry and not a catch-as-success: Prisma's `upsert` races on a cold
 * path (hrn:node:hadronmemory.com:dev:findings:prisma-upsert-not-race-safe).
 * Two first contacts for one identity both miss the row and both INSERT; the
 * loser's transaction aborts with P2002. Inside a PostgreSQL interactive
 * transaction that error cannot be swallowed (SQLSTATE 25P02), so the whole
 * transaction is retried from OUTSIDE the callback. The retry finds the
 * winner's row and takes the `update` branch, which for the GitHub path is a
 * real write (profile fields) that a swallow would have skipped.
 */

import type { Prisma, PrismaClient } from '../../../generated/prisma/client.js';
import { isHandleTaken } from '../lib/userHandle.js';
import { ensureUserPrincipal, RootNameTakenError } from '../lib/principal/mintPrincipal.js';
import { recordSignIn } from '../lib/signIns/records.js';
import { reserveGeneratedHandle, withClaimedRoot, type MintedRoot, type RootClaim } from '../lib/registry/claimedRoot.js';
import { authNeeds } from '../needs.js';

/** A server that has joined a registry mints a principal only for the account it creates (amalit-server#8924, `cor:aut:030:04`). */
const isIsland = () => authNeeds.use('registryMode')() === 'island';

/** `meta.target` spellings for each identity unique (the engine emits either mapping). */
const EMAIL_TARGETS = ['email', 'users_email_key'];
const GITHUB_ID_TARGETS = ['githubId', 'github_id', 'users_github_id_key'];
/** The handle uniques: the column unique and the `lower(handle)` functional index (what the engine reports for a case-variant). */
export const HANDLE_TARGETS = ['handle', 'lower(handle)', 'users_handle_key', 'users_handle_lower_uniq'];

/**
 * True when `err` is a P2002 whose constraint is one of `targets`. A missing or
 * unrelated `meta.target` is NOT a match: only the expected unique is a race we
 * understand, so everything else propagates.
 */
export function isUniqueViolationOn(err: unknown, targets: readonly string[]): boolean {
  const e = err as { code?: unknown; meta?: { target?: unknown } } | null | undefined;
  if (e?.code !== 'P2002') return false;
  const target = e.meta?.target;
  const names = Array.isArray(target) ? target : typeof target === 'string' ? [target] : [];
  return names.some((n) => typeof n === 'string' && targets.includes(n));
}

/** The magic link was spent by another request before this one could use it: nothing was created. */
export class MagicLinkSpentError extends Error {
  constructor() {
    super('the sign-in link was already used');
    this.name = 'MagicLinkSpentError';
  }
}

/**
 * #9666: the email-verified stamp matched no row: the account's address changed between the sign-in's read and its stamp. The
 * transaction rolls back (the use of the link with it), and `provisionEmailUser` starts over once: the new read finds whoever holds
 * the address now (or nobody, and creates the account).
 */
export class EmailStampRaceError extends Error {
  constructor(userId: string) {
    super(`the email-verified stamp matched no row for user ${userId}: the address changed during the sign-in`);
    this.name = 'EmailStampRaceError';
  }
}

/**
 * #8923 (D-2026-12-25-003): the one writer of the stamp. The person completed a sign-in email this server mailed to this
 * address; no provider or App sign-in comes here.
 */
async function stampEmailCodeVerified(tx: Prisma.TransactionClient, userId: string, email: string) {
  const stamped = await tx.$executeRaw`UPDATE users SET email_code_verified_at = (now() AT TIME ZONE 'UTC') WHERE id = ${userId} AND email = ${email}`;
  // #9595: the `email =` condition ties the stamp to the address the person proved. A row that no longer matches (the address
  // changed after it was read) is not stamped, and that must not pass as a sign-in that was: the error rolls the whole transaction
  // back, the use of the link included, and the person may try again with the same link inside its lifetime.
  if (stamped !== 1) throw new EmailStampRaceError(userId);
}

/**
 * The verified-email user, created on first contact.
 *
 * amalit-server#8924: only a NEW account claims a name. A user that exists is returned with no claim (and, on a server that has
 * joined a registry, no principal is minted for it and nobody is called); for a new one the handle is generated, reserved at the
 * registry and written with the user (so no row takes the database's default handle), in the claim wrapper's transaction.
 *
 * `spend` records the use of the sign-in link. A path that creates no user records it before anything else; the create path
 * records it INSIDE the creating transaction, so a failed claim (`REGISTRY_UNAVAILABLE`, or anything else) rolls the use back and the
 * person may try again with the same link inside its lifetime. A `spend` that answers false throws `MagicLinkSpentError`, so one link
 * creates at most one user. One retry on a lost email-unique race (#442), one on a handle collision, one on an address that changed
 * before the stamp (#9666, `EmailStampRaceError`); a second of any of them, and every other error, is thrown.
 */
export async function provisionEmailUser(
  db: PrismaClient,
  email: string,
  opts: { spend?: (db: PrismaClient | Prisma.TransactionClient) => Promise<boolean> } = {},
) {
  let retriedHandle = false;
  let retriedEmail = false;
  let retriedStamp = false;
  for (;;) {
    try {
      const existing = await db.user.findUnique({ where: { email } });
      if (existing) {
        // The use of the link is inside the transaction (amalit-server#9393), as it is inside the creating one: a write that
        // fails rolls the use back, so the person may try again with the same link.
        await db.$transaction(async (tx) => {
          if (opts.spend && !(await opts.spend(tx))) throw new MagicLinkSpentError();
          // #692: an island gives a user that has none its principal; a joined server leaves that to the backfill (S3c, S6).
          if (isIsland()) await ensureUserPrincipal(tx, existing);
          await stampEmailCodeVerified(tx, existing.id, email);
        });
        return existing;
      }
      const claim = await reserveGeneratedHandle(db);
      return await withClaimedRoot(db, claim, async (tx, claimed) => {
        if (opts.spend && !(await opts.spend(tx))) throw new MagicLinkSpentError();
        const u = await tx.user.create({ data: { email, handle: claimed.name, identityProvider: 'EMAIL', roles: ['READER'] } });
        const principalId = await ensureUserPrincipal(tx, u);
        await stampEmailCodeVerified(tx, u.id, email);
        return { value: u, minted: principalId ? { kind: 'user' as const, userId: u.id, principalId } : null };
      }, { regenerate: () => reserveGeneratedHandle(db) });
    } catch (err) {
      if (!retriedEmail && isUniqueViolationOn(err, EMAIL_TARGETS)) {
        retriedEmail = true;
        continue;
      }
      if (!retriedHandle && (err instanceof RootNameTakenError || isUniqueViolationOn(err, HANDLE_TARGETS))) {
        retriedHandle = true;
        continue;
      }
      if (!retriedStamp && err instanceof EmailStampRaceError) {
        retriedStamp = true;
        continue;
      }
      throw err;
    }
  }
}

/** Internal: the account the GitHub sign-in read was gone before its transaction; the sign-in starts over (and now creates). */
class ClaimRaceError extends Error {}

export interface ProvisionGithubProfile {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string;
}

/** The GitHub id names an account that was deleted: the sign-in is refused, never revived or re-created. */
export class GithubAccountDeletedError extends Error {
  constructor() {
    super('the GitHub account belongs to a deleted user');
    this.name = 'GithubAccountDeletedError';
  }
}

/**
 * The user a verified GitHub profile signs in to (#9058). GitHub's numeric id is the identity, as the provider id is
 * on the Google and Apple paths; the username is a label that can change hands.
 *
 * 1. A row holding `ghUser.id` is the account. If it is soft-deleted the sign-in is refused
 *    ({@link GithubAccountDeletedError}): the unique key still holds the id, so neither a sign-in nor a new account
 *    is possible, and a deleted account is never signed in to.
 * 2. Otherwise a LIVE row whose `githubUsername` is the login and whose `githubId` is NULL is claimed (its id is set),
 *    judged on the row locked FOR UPDATE so a concurrent claim with another id cannot overwrite it.
 *    A NULL id is how a row made without a GitHub sign-in looks (the seed and test fixtures set the username alone);
 *    a row with any id is never claimed by username, and its id is never overwritten.
 * 3. Otherwise a new user is created.
 *
 * Whoever else holds the login (a stale row whose owner renamed away, or a deleted row) is released in the same
 * transaction: its `githubUsername` is cleared, nothing else changes, and its owner still signs in by id.
 *
 * Each known collision is retried once: a pool-name race, a handle collision, and (#442) a githubId race (the retry
 * finds the winner's row by id), so the total is finite. A retry regenerates the handle.
 */
export async function resolveGithubUser(db: PrismaClient, ghUser: ProvisionGithubProfile) {
  let retriedPool = false;
  let retriedHandle = false;
  let retriedGithubId = false;
  let retriedClaimRace = false;
  for (;;) {
    // amalit-server#8924: only case 3 claims a name. Cases 1 and 2 (an existing account) are read first, outside the transaction, so
    // they reserve nothing and call nobody (they sign in with the registry down). A row that appears between this read and the
    // transaction takes the update branch there, mints nothing, and the reservation is released.
    const known = await db.user.findUnique({ where: { githubId: ghUser.id }, select: { id: true, deletedAt: true } });
    if (known?.deletedAt) throw new GithubAccountDeletedError();
    const byLogin = known
      ? null
      : await db.user.findFirst({ where: { githubUsername: ghUser.login, githubId: null, deletedAt: null }, select: { id: true } });
    const claim: RootClaim = known || byLogin
      ? { name: '', reservation: null }
      : await reserveGeneratedHandle(db, { seeds: [ghUser.login, ghUser.name] });
    let ghHandle = claim.name;
    try {
      // #692: the pool principal is minted in the same tx (a no-op for a user that has one).
      return await withClaimedRoot(db, claim, async (tx, claimed) => {
        ghHandle = claimed.name;
        const byId = await tx.user.findUnique({ where: { githubId: ghUser.id } });
        if (byId?.deletedAt) throw new GithubAccountDeletedError();
        let account = byId;
        if (!account) {
          // The claim is decided on the row LOCKED (FOR UPDATE), never on an unlocked read: two first contacts with different
          // ids for one no-id row both see `github_id IS NULL` without it, and the second would overwrite the first's id. Under
          // the lock the second waits, then reads the id the first committed and does not claim.
          const [held] = await tx.$queryRaw<{ id: string; github_id: number | null; deleted_at: Date | null }[]>`
            SELECT id, github_id, deleted_at FROM users WHERE github_username = ${ghUser.login} FOR UPDATE`;
          if (held && held.github_id === null && held.deleted_at === null) {
            account = await tx.user.findUniqueOrThrow({ where: { id: held.id } });
          }
        }
        await tx.user.updateMany({
          where: { githubUsername: ghUser.login, ...(account ? { id: { not: account.id } } : {}) },
          data: { githubUsername: null },
        });
        const profile = { githubUsername: ghUser.login, name: ghUser.name, avatarUrl: ghUser.avatar_url };
        // The read above found an account that is gone now: no name was claimed for a new one, so go round again.
        if (!account && !claimed.name) throw new ClaimRaceError();
        const user = account
          ? await tx.user.update({ where: { id: account.id }, data: { ...profile, githubId: ghUser.id } })
          : await tx.user.create({
              data: { ...profile, githubId: ghUser.id, handle: claimed.name, identityProvider: 'GITHUB', roles: ['READER'] },
            });
        // A new account claims; an existing one mints nothing on a server that has joined a registry (island: today's mint).
        const principalId = !account || isIsland() ? await ensureUserPrincipal(tx, user) : null;
        if (!account) await recordSignIn(tx, { userId: user.id, provider: 'github', via: 'signup' });
        const minted: MintedRoot | null =
          !account && principalId && claimed.reservation ? { kind: 'user', userId: user.id, principalId } : null;
        return { value: user, minted };
      }, { regenerate: () => reserveGeneratedHandle(db, { seeds: [ghUser.login, ghUser.name] }) });
    } catch (err: any) {
      if (err instanceof ClaimRaceError && !retriedClaimRace) {
        retriedClaimRace = true;
        continue;
      }
      if (err instanceof RootNameTakenError && !retriedPool) {
        retriedPool = true;
        continue;
      }
      if (isUniqueViolationOn(err, GITHUB_ID_TARGETS) && !retriedGithubId) {
        retriedGithubId = true;
        continue;
      }
      // Only a genuine handle collision is retryable (once): the error must name a handle
      // unique AND the name must be occupied now. Occupancy alone proves nothing about
      // which constraint fired, so an unknown or unrelated target never lands here.
      if (isUniqueViolationOn(err, HANDLE_TARGETS) && !retriedHandle && ghHandle !== '' && (await isHandleTaken(db, ghHandle))) {
        retriedHandle = true;
        continue;
      }
      throw err;
    }
  }
}
