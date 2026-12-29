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
 * In order, one local transaction per change. `suspended` flags the account and every pending link of the id; `lifted` clears the
 * account's flag and leaves a pending link's flag (the person asks for a new link: **Choice (not in the plan)**). A change for an id
 * that is neither an account here nor a pending link stores only the cursor. A failure stops at that change: the earlier ones stand.
 */
export async function applyChanges(db: PrismaClient, changes: readonly FeedChange[]): Promise<void> {
  for (const c of changes) {
    await db.$transaction(async (tx) => {
      const now = new Date();
      if (c.change === 'suspended') {
        await setUserRegistrySuspended(tx, c.id, now);
        await tx.registryPendingLink.updateMany({ where: { identityId: c.id, flaggedAt: null }, data: { flaggedAt: now } });
      } else {
        await setUserRegistrySuspended(tx, c.id, null);
      }
      await setFeedCursor(tx, BigInt(c.seq));
    });
  }
}
