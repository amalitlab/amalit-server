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

/** Managed, indexed memories scanned by one grouped statement. */
const SCAN_BATCH = 50;

const NOT_INDEXED: VectorIndexHealth = { indexed: 0, waiting: 0, failed: 0, lastError: null, lastErrorAt: null };

async function answerAll(ctx: Context, ids: string[]): Promise<Map<string, Answer>> {
  const rows = await ctx.db.memory.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { ...MEMORY_GATE_SELECT, vectorIndexEnabled: true },
  });
  // The read has no order of its own: put the rows in the caller's order, so the scan (and any partial failure) is deterministic.
  const place = new Map(ids.map((id, i) => [id, i]));
  rows.sort((a, b) => (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0));
  const out = new Map<string, Answer>(ids.map((id): [string, Answer] => [id, { kind: 'value', value: null }]));
  // The gate first, per memory; one memory's operational failure fails that memory's field, not the page.
  const gated = await Promise.all(rows.map(async (row) => {
    try { return { row, managed: await canManageMemoryConfig(ctx, row) }; }
    catch (error) { out.set(row.id, { kind: 'error', error }); return { row, managed: false }; }
  }));
  const managed = gated.filter((g) => g.managed).map((g) => g.row);
  const indexed = managed.filter((row) => memoryIsVectorIndexed(row));
  for (const row of managed) out.set(row.id, { kind: 'value', value: NOT_INDEXED });
  // One grouped statement per SCAN_BATCH managed, indexed memories, so a long list is covered in full and no statement
  // grows with it. A batch that fails fails its own memories only.
  for (let at = 0; at < indexed.length; at += SCAN_BATCH) {
    const batch = indexed.slice(at, at + SCAN_BATCH);
    try {
      const health = await loadVectorIndexHealth(ctx.db, batch.map((row) => row.id));
      for (const row of batch) out.set(row.id, { kind: 'value', value: health.get(row.id) ?? NOT_INDEXED });
    } catch (error) {
      for (const row of batch) out.set(row.id, { kind: 'error', error });
    }
  }
  return out;
}

/**
 * The health of a LIST of memories in one pass, for a surface that is not a GraphQL list (the MCP memory list): every id
 * is gated first, then the managed, indexed ones are scanned in the order given, SCAN_BATCH to a statement. A memory the
 * caller does not manage, or whose answer failed, is absent from the result.
 */
export async function vectorIndexForList(ctx: Context, ids: string[]): Promise<Map<string, VectorIndexHealth>> {
  const answers = await answerAll(ctx, ids);
  const health = new Map<string, VectorIndexHealth>();
  for (const [id, a] of answers) {
    if (a.kind === 'error') { console.warn(`[vectorIndexForList] ${id} skipped:`, a.error); continue; }
    if (a.value) health.set(id, a.value);
  }
  return health;
}

function batched(ctx: Context, memoryId: string): Promise<Answer> {
  let batch = batches.get(ctx);
  if (!batch) {
    const ids = new Set<string>();
    const result = Promise.resolve().then(() => {
      batches.delete(ctx);
      return answerAll(ctx, [...ids]);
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
