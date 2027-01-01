/**
 * amalit-server#8923 (S2b) — was the account never connected to another server (QAMJ "unlinked")? All three: its
 * receipt is held by THIS server, it never asked a link to another, and no link is in progress for its id. No receipt
 * answers no (fail closed), and so does a server with no settings, which cannot tell that a receipt is its own.
 *
 * ## The rule for a writer of a link target or a pending link (amalit-server#9595, from #9399)
 *
 * The merge refusal (`MERGE_SOURCE_LINKED`) keys on the account's IDENTITY ID, and the link rows are read under the account
 * locks. So a slice that adds a writer of `registryLinkTarget` or `registryPendingLink` must:
 *  1. require the account's identity id (a pending link is keyed by it; a link target's user must hold one), and refuse without it,
 *     because a row for an account with no identity id is invisible to the refusal;
 *  2. serialize with the account row: lock the `users` row `FOR UPDATE` in the same transaction before it writes, so that a merge
 *     that holds the account locks either sees the row, or the writer waits and then judges the account again (a merged-away
 *     account takes no link). A write that creates and removes no row and changes no column this check reads (a flag-only write)
 *     leaves the refusal's answer as it was, so it has nothing to order and takes no lock: rule 1 still applies to it.
 * `registryLinkWriters9595.test.ts` fails when production code writes either table outside its allowlist. Today the allowlist
 * holds one file, `applyChange.ts` (#9457): the registry feed's `suspended` change sets `flaggedAt` on the pending links of an
 * identity id, a flag-only write (this check counts a pending link whether or not it is flagged). A slice that adds a writer cites
 * this rule and lists its file there.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';

/**
 * How long the fresh read waits for a second connection (and for its answer). Longer than a healthy pool needs (the pool answers
 * in milliseconds), shorter than the pool's own timeout (`pool_timeout`, 10 s by default), so a starved pool refuses the merge
 * quickly instead of stalling it.
 */
export const FRESH_READ_BOUND_MS = 2_000;

/** Either kind of client: the merge asks on its transaction, the preview on the request's client. */
type Reader = Prisma.TransactionClient | PrismaClient;

async function unlinked(client: Reader, userId: string, identityId: string): Promise<boolean> {
  const here = activeRegistryConfig()?.serverId;
  const user = await client.user.findUnique({ where: { id: userId }, select: { principalId: true } });
  if (!here || !user?.principalId) return false;
  const receipt = await client.registryReceipt.findUnique({ where: { principalId: user.principalId }, select: { holderServer: true } });
  if (receipt?.holderServer !== here) return false;
  if ((await client.registryLinkTarget.count({ where: { userId } })) > 0) return false;
  return (await client.registryPendingLink.count({ where: { identityId } })) === 0;
}

/**
 * Asked on `client` (the merge's transaction, or the request's client for the preview) and again on a second connection of `fresh`
 * (default: the shared client): a SERIALIZABLE merge keeps the snapshot it took before it waited for its locks, so a link asked for
 * during that wait shows only on the fresh read.
 *
 * The second connection comes from the pool the merge's transaction already holds one of, so the wait for it is bounded
 * ({@link FRESH_READ_BOUND_MS}) and fails closed (#9595): when the wait ends, or the fresh read fails for any reason, the answer is
 * `false` ("linked"), so a starved pool refuses the merge and never stalls it. An unbounded wait stalls every concurrent merge
 * behind the pool's timeout (#2426, #3534).
 */
export async function registrySourceUnlinked(
  client: Reader, userId: string, identityId: string, fresh?: PrismaClient,
): Promise<boolean> {
  if (!(await unlinked(client, userId, identityId))) return false;
  // Loaded on use: `fed`'s fill is the first import of every script and loads no client (#8004).
  const reader = fresh ?? (await import('../../../shared/integrations/db/client.js')).db;
  let timer: NodeJS.Timeout | undefined;
  // A read that fails, or that ends after the bound, is "linked". The late result of a read that lost the race is dropped. That read is
  // not cancelled: it stays queued for a pool connection and runs, read-only, when one frees; its answer goes nowhere.
  const asked = unlinked(reader, userId, identityId).catch(() => false);
  const bound = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), FRESH_READ_BOUND_MS); });
  try {
    return await Promise.race([asked, bound]);
  } finally {
    clearTimeout(timer);
  }
}
