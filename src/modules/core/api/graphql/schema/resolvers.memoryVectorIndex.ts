/**
 * #358 (QJF answer A): `Memory.vectorIndex`, a memory's vector-index health, for those who may MANAGE the memory.
 *
 * Null for everyone else, a plain reader and an outsider alike, whatever the memory's indexing state, so the field says
 * nothing about it (the same gate as `retryFailedEmbeddings`: `requireMemoryManageAccess`). The gate runs on every
 * resolve and never leans on the parent (#552). Counts and `lastError` are in `lib/embedding/vectorIndexHealth.ts`.
 *
 * Every parent raised in the same tick shares ONE read of the memory rows and, AFTER the gate, ONE grouped statement
 * over the managed, indexed ones: a caller who may not manage a memory never causes a scan of it (the repo has no
 * DataLoader; GraphQL calls a list's item resolvers synchronously).
 */
import type { Context } from './resolvers.helpers.js';
import { memoryIsVectorIndexed } from '../../../lib/embedding/indexing.js';
import { loadVectorIndexHealth, type VectorIndexHealth } from '../../../lib/embedding/vectorIndexHealth.js';
import { canManageMemoryConfig, MEMORY_GATE_SELECT } from './resolvers.memoryConfig.js';

type Answer = { kind: 'value'; value: VectorIndexHealth | null } | { kind: 'error'; error: unknown };
type Batch = { ids: Set<string>; result: Promise<Map<string, Answer>> };
const batches = new WeakMap<Context, Batch>();

const NOT_INDEXED: VectorIndexHealth = { indexed: 0, waiting: 0, failed: 0, lastError: null, lastErrorAt: null };

async function answerAll(ctx: Context, ids: string[], scanCap = Infinity): Promise<{ answers: Map<string, Answer>; cappedOut: number }> {
  const rows = await ctx.db.memory.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { ...MEMORY_GATE_SELECT, vectorIndexEnabled: true },
  });
  const out = new Map<string, Answer>(ids.map((id): [string, Answer] => [id, { kind: 'value', value: null }]));
  // The gate first, per memory; one memory's operational failure fails that memory's field, not the page.
  const gated = await Promise.all(rows.map(async (row) => {
    try { return { row, managed: await canManageMemoryConfig(ctx, row) }; }
    catch (error) { out.set(row.id, { kind: 'error', error }); return { row, managed: false }; }
  }));
  const managed = gated.filter((g) => g.managed).map((g) => g.row);
  // The cap bounds the SCAN, after the gate: it counts managed, indexed memories only, never one the caller may merely write.
  const managedIndexed = managed.filter((row) => memoryIsVectorIndexed(row));
  const indexed = managedIndexed.slice(0, scanCap);
  const cappedOut = managedIndexed.length - indexed.length;
  for (const row of managed) out.set(row.id, { kind: 'value', value: memoryIsVectorIndexed(row) ? null : NOT_INDEXED });
  if (indexed.length > 0) {
    try {
      const health = await loadVectorIndexHealth(ctx.db, indexed.map((row) => row.id));
      for (const row of indexed) out.set(row.id, { kind: 'value', value: health.get(row.id) ?? NOT_INDEXED });
    } catch (error) {
      for (const row of indexed) out.set(row.id, { kind: 'error', error });
    }
  }
  return { answers: out, cappedOut };
}

/**
 * The health of a LIST of memories in one pass, for a surface that is not a GraphQL list (the MCP memory list): every
 * id is gated first, and at most `cap` managed, indexed memories are scanned, in the order given. A memory the caller
 * does not manage, whose answer failed, or that fell past the cap is absent from `health`; `cappedOut` counts the ones
 * past the cap, so the surface can say so.
 */
export async function vectorIndexForList(
  ctx: Context, ids: string[], cap: number,
): Promise<{ health: Map<string, VectorIndexHealth>; cappedOut: number }> {
  const { answers, cappedOut } = await answerAll(ctx, ids, cap);
  const health = new Map<string, VectorIndexHealth>();
  for (const [id, a] of answers) {
    if (a.kind === 'error') { console.warn(`[vectorIndexForList] ${id} skipped:`, a.error); continue; }
    if (a.value) health.set(id, a.value);
  }
  return { health, cappedOut };
}

function batched(ctx: Context, memoryId: string): Promise<Answer> {
  let batch = batches.get(ctx);
  if (!batch) {
    const ids = new Set<string>();
    const result = Promise.resolve().then(() => {
      batches.delete(ctx);
      return answerAll(ctx, [...ids]).then((r) => r.answers);
    });
    batch = { ids, result };
    batches.set(ctx, batch);
  }
  batch.ids.add(memoryId);
  return batch.result.then((answers) => answers.get(memoryId) ?? { kind: 'value', value: null });
}

export const memoryVectorIndexFieldResolvers = {
  Memory: {
    vectorIndex: async (memory: { id: string }, _: unknown, ctx: Context): Promise<VectorIndexHealth | null> => {
      const answer = await batched(ctx, memory.id);
      if (answer.kind === 'error') throw answer.error;
      return answer.value;
    },
  },
};
