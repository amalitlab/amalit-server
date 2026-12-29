/**
 * amalit-server#8929 (S9, item 2) — the server's one cursor into the registry's change feed.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { callRegistry } from './registryClient.js';
import { readRegistryState, setFeedCursor, touchRegistryWord } from './registryState.js';

/**
 * When the cursor is empty: reads the feed's `last`, stores it, then asks for the changes after it once, so the registry moves its own
 * position for this server and does not push the whole old feed (**Choice (not in the plan):** the second call). A server that has
 * not yet claimed or linked anything holds nothing the old feed could change. The cursor is set before the server's first claim or link.
 * A failed second call leaves the cursor set (the registry's pushes of old changes are then skipped, one by one).
 */
export async function ensureFeedCursor(db: PrismaClient): Promise<void> {
  const state = await readRegistryState(db);
  if (state?.feedCursor != null) return;
  const { last } = await callRegistry((c) => c.changes());
  await setFeedCursor(db, BigInt(last));
  await touchRegistryWord(db);
  try {
    await callRegistry((c) => c.changes(last));
  } catch {
    log.warn({ event: 'fed.feed.position_not_moved' });
  }
}
