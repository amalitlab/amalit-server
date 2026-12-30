/**
 * amalit-server#8929 (S9, item 2) — the server's one cursor into the registry's change feed.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { anyUserHoldsIdentity } from '../../auth/lib/registry/identityColumns.js';
import { callRegistry } from './registryClient.js';
import { readRegistryState, setFeedCursor, touchRegistryWord } from './registryState.js';

/**
 * When the cursor is empty: reads the feed's `last`, stores it, then asks for the changes after it once, so the registry moves its own
 * position for this server and does not push the whole old feed (**Choice (not in the plan):** the second call). The cursor is set before
 * the server's first claim or link.
 *
 * **A server that already holds identities** (it claimed names before this slice could hear the feed: an upgrade) has missed what the feed held
 * since, so its cursor starts at 0 and the pull that follows applies everything; jumping to `last` would silently drop every suspension
 * issued before the upgrade. A failed second call leaves the cursor set (the registry's pushes of old changes are then skipped, one by one).
 */
export async function ensureFeedCursor(db: PrismaClient): Promise<void> {
  const state = await readRegistryState(db);
  if (state?.feedCursor != null) return;
  // An account or a pending link (#8921) already holds an id: the feed has changes for it that this server has not seen.
  if (await anyUserHoldsIdentity(db) || (await db.registryPendingLink.findFirst({ select: { jti: true } })) !== null) {
    await setFeedCursor(db, 0n);
    return;
  }
  const { last } = await callRegistry((c) => c.changes());
  await setFeedCursor(db, BigInt(last));
  await touchRegistryWord(db);
  try {
    await callRegistry((c) => c.changes(last));
  } catch {
    log.warn({ event: 'fed.feed.position_not_moved' });
  }
}
