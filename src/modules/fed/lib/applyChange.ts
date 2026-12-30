/**
 * amalit-server#8929 (S9, item 3) — what a change of the registry's feed does here: the suspension flag on an account, the flag on a
 * pending link, and the cursor. Nothing else about a change is stored, and nothing is deleted.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { setUserRegistrySuspended } from '../../auth/lib/registry/identityColumns.js';
import { setFeedCursor } from './registryState.js';

export interface FeedChange {
  seq: number;
  id: string;
  change: 'suspended' | 'lifted';
}

/**
 * In order, one local transaction per change, under a lock on the state row: a change at or below the cursor writes nothing. `suspended` flags the account and every pending link of the id; `lifted` clears the
 * account's flag and leaves a pending link's flag (the person asks for a new link: **Choice (not in the plan)**). A change for an id
 * that is neither an account here nor a pending link stores only the cursor. A failure stops at that change: the earlier ones stand.
 */
export async function applyChanges(db: PrismaClient, changes: readonly FeedChange[]): Promise<void> {
  for (const c of changes) {
    await db.$transaction(async (tx) => {
      // The state row is locked and the cursor read first: a change at or below the cursor was applied already, and an older change that
      // arrives late (a pull that fetched it before a push applied the next one) must not undo what the newer one did. The push route takes
      // no lock, and two servers of one deployment may pull together, so this check is the one place that holds the order.
      await tx.$executeRaw`INSERT INTO registry_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
      const [state] = await tx.$queryRaw<Array<{ feed_cursor: bigint | null }>>`SELECT feed_cursor FROM registry_state WHERE id = 1 FOR UPDATE`;
      if (state?.feed_cursor != null && BigInt(c.seq) <= state.feed_cursor) return;
      const now = new Date();
      // Each kind by name: a kind this code does not know (the feed's type may grow) stores the cursor and nothing else, never a clear.
      if (c.change === 'suspended') {
        await setUserRegistrySuspended(tx, c.id, now);
        await tx.registryPendingLink.updateMany({ where: { identityId: c.id, flaggedAt: null }, data: { flaggedAt: now } });
      } else if (c.change === 'lifted') {
        await setUserRegistrySuspended(tx, c.id, null);
      }
      await setFeedCursor(tx, BigInt(c.seq));
    });
  }
}
