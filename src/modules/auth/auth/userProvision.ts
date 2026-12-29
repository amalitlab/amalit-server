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

import type { PrismaClient } from '../../../generated/prisma/client.js';
import { generateUniqueHandle, isHandleTaken } from '../lib/userHandle.js';
import { ensureUserPrincipal, RootNameTakenError } from '../lib/principal/mintPrincipal.js';
import { recordSignIn } from '../lib/signIns/records.js';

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

/** The verified-email user, created on first contact. One retry on an email-unique race. */
export async function provisionEmailUser(db: PrismaClient, email: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      // #692: the pool principal is minted in the same tx (idempotent on the update branch).
      return await db.$transaction(async (tx) => {
        const u = await tx.user.upsert({
          where: { email },
          create: { email, identityProvider: 'EMAIL', roles: ['READER'] },
          update: {},
        });
        await ensureUserPrincipal(tx, u);
        // #8923 (D-2026-12-25-003): the one writer of the stamp. The person completed a sign-in email this server
        // mailed to this address; no provider or App sign-in comes here.
        await tx.$executeRaw`UPDATE users SET email_code_verified_at = (now() AT TIME ZONE 'UTC') WHERE id = ${u.id} AND email = ${email}`;
        return u;
      });
    } catch (err) {
      if (attempt < 1 && isUniqueViolationOn(err, EMAIL_TARGETS)) continue;
      throw err;
    }
  }
}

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
  for (;;) {
    const ghHandle = await generateUniqueHandle(db, { seeds: [ghUser.login, ghUser.name] });
    try {
      // #692: the pool principal is minted in the same tx (a no-op for a user that has one).
      return await db.$transaction(async (tx) => {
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
        const user = account
          ? await tx.user.update({ where: { id: account.id }, data: { ...profile, githubId: ghUser.id } })
          : await tx.user.create({
              data: { ...profile, githubId: ghUser.id, handle: ghHandle, identityProvider: 'GITHUB', roles: ['READER'] },
            });
        await ensureUserPrincipal(tx, user);
        if (!account) await recordSignIn(tx, { userId: user.id, provider: 'github', via: 'signup' });
        return user;
      });
    } catch (err: any) {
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
      if (isUniqueViolationOn(err, HANDLE_TARGETS) && !retriedHandle && (await isHandleTaken(db, ghHandle))) {
        retriedHandle = true;
        continue;
      }
      throw err;
    }
  }
}
