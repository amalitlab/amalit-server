/**
 * #358 (QJF answer A): `Memory.vectorIndex`, a memory's vector-index health, for those who may MANAGE the memory.
 *
 * Null for everyone else, a plain reader and an outsider alike, whatever the memory's indexing state, so the field says
 * nothing about it (the same gate as `retryFailedEmbeddings`: `requireMemoryManageAccess`). The gate runs on every
 * resolve and never leans on the parent (#552). Counts and `lastError` are in `lib/embedding/vectorIndexHealth.ts`.
 *
 * Every parent raised in the same tick shares ONE read of the memory rows and ONE grouped statement over the indexed
 * ones (the repo has no DataLoader; GraphQL calls a list's item resolvers synchronously).
 */
import type { Context } from './resolvers.helpers.js';
import { memoryIsVectorIndexed } from '../../../lib/embedding/indexing.js';
import { loadVectorIndexHealth, type VectorIndexHealth } from '../../../lib/embedding/vectorIndexHealth.js';
import { canManageMemoryConfig, MEMORY_GATE_SELECT, type MemoryGateRow } from './resolvers.memoryConfig.js';

type Gate = MemoryGateRow & { vectorIndexEnabled: boolean };
type Batch = { ids: Set<string>; result: Promise<{ rows: Map<string, Gate>; health: Map<string, VectorIndexHealth> }> };
const batches = new WeakMap<Context, Batch>();

function batched(ctx: Context, memoryId: string): Promise<{ row: Gate | undefined; health: VectorIndexHealth | undefined }> {
  let batch = batches.get(ctx);
  if (!batch) {
    const ids = new Set<string>();
    const result = Promise.resolve().then(async () => {
      batches.delete(ctx);
      const found = await ctx.db.memory.findMany({
        where: { id: { in: [...ids] }, deletedAt: null },
        select: { ...MEMORY_GATE_SELECT, vectorIndexEnabled: true },
      });
      const rows = new Map<string, Gate>(found.map((m) => [m.id, m as Gate]));
      // Only indexed memories are scanned; a memory that is not indexed reads as zeros below.
      const health = await loadVectorIndexHealth(ctx.db, found.filter((m) => memoryIsVectorIndexed(m)).map((m) => m.id));
      return { rows, health };
    });
    batch = { ids, result };
    batches.set(ctx, batch);
  }
  batch.ids.add(memoryId);
  return batch.result.then(({ rows, health }) => ({ row: rows.get(memoryId), health: health.get(memoryId) }));
}

const NOT_INDEXED: VectorIndexHealth = { indexed: 0, waiting: 0, failed: 0, lastError: null, lastErrorAt: null };

export const memoryVectorIndexFieldResolvers = {
  Memory: {
    vectorIndex: async (memory: { id: string }, _: unknown, ctx: Context): Promise<VectorIndexHealth | null> => {
      const { row, health } = await batched(ctx, memory.id);
      if (!row || !(await canManageMemoryConfig(ctx, row))) return null;
      return memoryIsVectorIndexed(row) ? (health ?? NOT_INDEXED) : NOT_INDEXED;
    },
  },
};
