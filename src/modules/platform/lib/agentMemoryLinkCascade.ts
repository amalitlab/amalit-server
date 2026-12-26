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

/** `core`'s slot `afterMemorySoftDeleted`: runs in the delete's transaction, after the tombstone, under the memory row's lock. */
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
 */
export async function removeDanglingAgentLinks(
  db: Pick<PrismaClient, 'agentMemoryItem'>, batchSize = 500, onBatch?: (removedSoFar: number) => void,
): Promise<number> {
  let removed = 0;
  for (;;) {
    const rows = await db.agentMemoryItem.findMany({ where: DANGLING_AGENT_LINK, select: { id: true }, take: batchSize, orderBy: { id: 'asc' } });
    if (rows.length === 0) return removed;
    removed += (await db.agentMemoryItem.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })).count;
    onBatch?.(removed);
  }
}
