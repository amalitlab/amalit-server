import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';

/**
 * #8736 (ruling QAFI = b; hrn:node:hadronmemory.com:specs:cor:dmo:010:05, hrn:node:hadronmemory.com:specs:cor:dmo:010:04):
 * an Agent's link to a memory (`AgentMemoryItem`, a pure link) is removed with its target, not left to dangle. A pure link
 * is truly removed, not tombstoned, so these are hard deletes, and they also take a link row that was itself soft-deleted.
 *
 * Restoring a soft-deleted memory does NOT bring its links back: the rows are gone, and an Agent's admin attaches the
 * memory again if they want it.
 *
 * `AgentMemoryItem` is `platform`'s table; the two doors that delete a memory (`core`) and an organization (`auth`) ask
 * for these through their slots (`afterMemorySoftDeleted`, `removeOrganizationAgentMemoryLinks`).
 */

type Db = Pick<Prisma.TransactionClient, 'agentMemoryItem'>;

/**
 * `core`'s slot `afterMemorySoftDeleted`, and `deleteAgent` for the Agent's system memory: runs in the transaction that wrote
 * the tombstone, right after it. The lock each door holds on the memory row then: `deleteMemory` and `mergeMemories` (its
 * source) `FOR UPDATE`; `deleteAgent` `FOR SHARE` (its authority anchor), raised to `FOR NO KEY UPDATE` by its plain update.
 *
 * #8847 item 7: none of these locks keeps a link from being attached at the same moment. An attach that read the memory as
 * live before the delete committed inserts its row afterwards: the foreign key takes `FOR KEY SHARE`, which `FOR NO KEY
 * UPDATE` does not block and `FOR UPDATE` only delays, and the row it checks still exists. Such a link dangles. The reads
 * that filter on `AGENT_LINK_MEMORY_LIVE` leave it out: `Agent.memoryItems` (#8736), the App key's listing, chat retrieval
 * and chat scope (#8847), the installed Apps' Agent links, the upload target, and the clone with its blockers (#8988), and the
 * Agent-of-a-chat pick, the App's listed memories and the publish guards (#9075): every read that returns a link or judges what
 * an Agent may publish. Locks and revocations see every live link row on purpose (the publish lock reads and
 * `revokeLinksForeignToTenant`: a revocation that skipped one would leave it live). The backfill below removes it.
 */
export async function removeAgentLinksOfMemory(tx: Db, memoryId: string): Promise<number> {
  return (await tx.agentMemoryItem.deleteMany({ where: { memoryId } })).count;
}

/** `auth`'s slot `removeOrganizationAgentMemoryLinks`: every link to a memory the organization owns, deleted or not. */
export async function removeAgentLinksOfOrganization(tx: Db, organizationId: string): Promise<number> {
  return (await tx.agentMemoryItem.deleteMany({ where: { memory: { organizationId } } })).count;
}

/** The links that already dangle: their memory is soft-deleted, or belongs to a soft-deleted organization. */
export const DANGLING_AGENT_LINK = {
  OR: [{ memory: { deletedAt: { not: null } } }, { memory: { organization: { deletedAt: { not: null } } } }],
} satisfies Prisma.AgentMemoryItemWhereInput;

/** The backfill's read-only count: how many links dangle, and how many of them are live rows (`deletedAt` null). */
export async function countDanglingAgentLinks(db: Pick<PrismaClient, 'agentMemoryItem'>): Promise<{ total: number; live: number }> {
  const [total, live] = await Promise.all([
    db.agentMemoryItem.count({ where: DANGLING_AGENT_LINK }),
    db.agentMemoryItem.count({ where: { AND: [DANGLING_AGENT_LINK, { deletedAt: null }] } }),
  ]);
  return { total, live };
}

/**
 * The backfill's write: removes the dangling links in batches of `batchSize`; returns how many it removed. `onBatch` is told the
 * running total after each batch, so a caller whose later batch fails can still say how far it got.
 *
 * #8847 item 1: the delete takes the batch's ids AND the dangling predicate again, so a memory (or an organization) restored
 * between the select and the delete keeps its link. A batch that deletes nothing (its rows were restored meanwhile) does not
 * end the run: the next select no longer finds them and goes on to the later rows. Only a select that returns the very ids
 * of a batch that deleted nothing ends it, so a select and a delete that disagree cannot loop (BLIND B1 of #8984).
 */
export async function removeDanglingAgentLinks(
  db: Pick<PrismaClient, 'agentMemoryItem'>, batchSize = 500, onBatch?: (removedSoFar: number) => void,
): Promise<number> {
  let removed = 0;
  let emptyBatch: string | undefined;
  for (;;) {
    const rows = await db.agentMemoryItem.findMany({ where: DANGLING_AGENT_LINK, select: { id: true }, take: batchSize, orderBy: { id: 'asc' } });
    if (rows.length === 0) return removed;
    const ids = rows.map((r) => r.id);
    const { count } = await db.agentMemoryItem.deleteMany({ where: { AND: [{ id: { in: ids } }, DANGLING_AGENT_LINK] } });
    if (count === 0) {
      if (ids.join() === emptyBatch) return removed;
      emptyBatch = ids.join();
      continue;
    }
    emptyBatch = undefined;
    removed += count;
    onBatch?.(removed);
  }
}
