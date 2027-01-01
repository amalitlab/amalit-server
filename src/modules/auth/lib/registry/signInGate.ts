/**
 * amalit-server#8929 (S9, item 6) — what a suspension does here: on a server whose policy is `block`, an account the registry suspended
 * cannot start a new sign-in. It deletes nothing and ends no session. A session, key or other credential that already exists is refused
 * by its own check where it is resolved (amalit-server#9623, `credentialSuspension.ts`), not here.
 *
 * It makes no registry call. It reads the one column the feed set (`users.registry_suspended_at`), and, for an account that is not
 * flagged, asks the slot `registryFeedSilent` only to say in the log that the check ran on old word.
 *
 * `ACCOUNT_SUSPENDED` is shown only after the sign-in has been proven (a link or code entered, a provider's callback, a passkey
 * assertion). Asking for a link or a code answers a suspended account exactly as any other, so no one learns by typing an address that it
 * has an account here and that it is suspended.
 */
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { log } from '../../../../shared/lib/log/index.js';
import { registrySuspensionPolicy } from '../../../../shared/lib/registryConfig.js';
import { authNeeds } from '../../needs.js';

/** The sign-in is refused: the registry suspended this account and this server's policy is `block`. */
export class AccountSuspended extends GraphQLError {
  constructor() {
    super('This account is suspended.', { extensions: { code: 'ACCOUNT_SUSPENDED' } });
  }
}

/**
 * Is a merge of these two accounts refused because the registry suspended one of them (`MERGE_ACCOUNT_SUSPENDED`)? On a server whose policy
 * is `block`, yes when either row has `registry_suspended_at` set: the suspension mark goes with the merged-away account, so a merge
 * would let a suspended person sign in again through the other. With `ignore` a suspension blocks no sign-in, so it blocks no merge; on an
 * island the column is never set. Reads the two rows the caller already holds: no query and no registry call.
 */
export function mergeBlockedBySuspension(
  source: { registrySuspendedAt: Date | null; localSuspendedAt: Date | null },
  target: { registrySuspendedAt: Date | null; localSuspendedAt: Date | null },
): boolean {
  // amalit-server#9738: this server's own suspension refuses a merge everywhere, for the same reason as the registry's.
  if (source.localSuspendedAt != null || target.localSuspendedAt != null) return true;
  if (authNeeds.use('registryMode')() === 'island') return false;
  if (registrySuspensionPolicy() === 'ignore') return false;
  return source.registrySuspendedAt != null || target.registrySuspendedAt != null;
}

const SKIPPED_LINE_EVERY_MS = 60_000;
let lastSkippedLineAt: number | null = null;

export function resetSignInGateLogForTests(): void {
  lastSkippedLineAt = null;
}

/**
 * Throws {@link AccountSuspended} when the policy is `block` and the account is flagged. On an island, or with policy `ignore`, returns.
 * An account that is not flagged signs in as usual; while the feed is silent, one line a minute says the check was skipped (no identity id).
 */
export async function assertMayStartSignIn(db: PrismaClient | Prisma.TransactionClient, userId: string): Promise<void> {
  const row = await db.user.findUnique({ where: { id: userId }, select: { registrySuspendedAt: true, localSuspendedAt: true } });
  // amalit-server#9738: this server's own suspension refuses a new sign-in everywhere, also on an island and under `ignore`.
  if (row?.localSuspendedAt) throw new AccountSuspended();
  if (authNeeds.use('registryMode')() === 'island') return;
  if (registrySuspensionPolicy() === 'ignore') return;
  if (row?.registrySuspendedAt) throw new AccountSuspended();
  if (await authNeeds.use('registryFeedSilent')(db)) {
    const now = Date.now();
    if (lastSkippedLineAt === null || now - lastSkippedLineAt >= SKIPPED_LINE_EVERY_MS) {
      lastSkippedLineAt = now;
      log.warn({ event: 'auth.sign_in.suspension_check_skipped' });
    }
  }
}
