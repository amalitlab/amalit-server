import type { Memory, Prisma } from '../../../../../generated/prisma/index.js';
import { softDeleteMemoryAssets } from '../../../lib/asset/memoryDelete.js';
import { coreNeeds } from '../../../needs.js';
import { lockMemoryStructure } from '../../../lib/memoryStructureLock.js';
import { MEMORY_REMOVAL_OPS, assertMemoryMayBeRemoved } from '../../../lib/memoryRemoval.js';
import { memoryAccessRules } from '../../../lib/auth/memoryAccessRules.js';
import type { Context } from './resolvers.helpers.js';
import { isUndeletableSystemMemory, undeletableSystemMemoryError } from './resolvers.memoryDeleteAccess.js';

/**
 * The transactional half of `deleteMemory`: everything it does once the caller has been judged outside the transaction. Shared by the
 * resolver and by the #5394 hand-run deletion script (`scripts/db/delete-no-app-chat-memories-5394.ts`), so the script deletes through
 * exactly the resolver's path and takes exactly what it takes, nothing more:
 *   - the memory row's `deleted_at` (a soft delete; a re-delete changes nothing, FR-014 idempotency);
 *   - the memory's live assets' `deleted_at`, at the same instant (#5124), so the asset janitor purges their bytes after its window;
 *   - the links modules above keep to it, removed through `core`'s slot `afterMemorySoftDeleted` (#8736: `platform`'s Agent-memory links).
 *   - its live Channels, each with its chat root, through `core`'s slot `channelsOfMemory` (#8892, D-2026-12-11-002: a memory is
 *     deleted together with its Channels; `MEMORY_HOSTS_CHANNEL` is gone).
 * It refuses, writing nothing, while the memory holds a question (`assertMemoryMayBeRemoved`). Nodes, edges, chat roots and messages, subscriptions and member rows are not touched:
 * they stay behind the tombstoned memory, as for every deleteMemory.
 *
 * `authorize` re-judges the caller against the row read under its `FOR UPDATE` lock (a transfer may commit between the outer check and
 * this transaction). Lock order is unchanged from the resolver: install authority, the Channel lock, the memory row, then each
 * Channel's post path (`channelsOfMemory.softDeleteAll`).
 *
 * Returns true when this call wrote the tombstone, false when the memory was already deleted.
 */
export async function deleteMemoryInTx(
  tx: Prisma.TransactionClient,
  ctx: Context,
  memoryId: string,
  authorize: (tx: Prisma.TransactionClient, current: Memory) => Promise<void>,
): Promise<boolean> {
  // #2044: an install memory's authority before the memory row lock below.
  await memoryAccessRules().writeAuthorityLocks.first({ tx, ctx, memoryId });
  // #8892: the memory's Channels are soft-deleted with it, below, under the memory-level lock Channel creation also
  // takes (`lockMemoryStructure`), so a Channel cannot land between that write and the tombstone (Copilot on PR #1165,
  // round 2, for the refusal this replaced).
  await lockMemoryStructure(tx, memoryId);
  // A transfer can commit after the first authorization and before this
  // transaction starts. Lock and recheck the current owner before the
  // tombstone write; the pre-transfer caller must not delete the new
  // tenant's memory after waiting on the row.
  await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
  const current = await tx.memory.findUniqueOrThrow({ where: { id: memoryId } });
  await authorize(tx, current);
  if (isUndeletableSystemMemory(current)) {
    throw undeletableSystemMemoryError();
  }
  // Spec 013 FR-014: idempotency. A re-delete on an already-soft-deleted
  // memory returns true without overwriting the original deletedAt. The
  // conditional updateMany closes the read-then-write race so deletedAt is
  // set once. Secrets are org/user-owned only (#696), so there are no
  // memory-scoped secrets to sweep here anymore.
  //
  // Lock the memory before checking question containment and tombstoning it.
  const [row] = await tx.$queryRaw<Array<{ deleted_at: Date | null }>>`
    SELECT deleted_at FROM memories WHERE id = ${memoryId} FOR UPDATE`;
  if (row && row.deleted_at === null) {
    await assertMemoryMayBeRemoved(tx, memoryId, MEMORY_REMOVAL_OPS.deleteMemory);
  }
  const deletedAt = new Date();
  // #8892: the memory's Channels go with it, in this transaction, before its tombstone and only on the call that writes
  // it. Under the structure key Channel creation takes, so none lands between this and the tombstone.
  if (row && row.deleted_at === null) {
    const roots = await coreNeeds.use('channelsOfMemory')().softDeleteAll(tx, { memoryId, actor: ctx.userId ?? null, at: deletedAt });
    // Their chat roots, as `deleteChannel` does: a Channel's address stays reserved by its tombstoned row.
    if (roots.length > 0) {
      await tx.node.updateMany({ where: { id: { in: [...roots] }, deletedAt: null }, data: { deletedAt, deletedBy: ctx.userId ?? null } });
    }
  }
  const { count } = await tx.memory.updateMany({
    where: { id: memoryId, deletedAt: null },
    data: { deletedAt },
  });
  // #5124: the memory's files go with it, at the same instant, so the janitor reclaims them. A re-delete touches nothing.
  if (count === 1) {
    await softDeleteMemoryAssets(tx, memoryId, deletedAt);
    // #8736 (ruling QAFI = b): the Agents' links to the memory go with it, in this transaction, so none dangles.
    await coreNeeds.use('afterMemorySoftDeleted')(tx, { memoryId });
  }
  return count === 1;
}
