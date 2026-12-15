/**
 * #358 (QJF answer A): a memory's vector-index health for its managers: how many live nodes are indexed, waiting and
 * failed, and the last failure.
 *
 * The three counts are DISJOINT with precedence failed > waiting > indexed, so a node is counted once, in the first of
 * those it meets:
 *   - failed:  `embedding_failed_at` set. The column is stamped on EVERY failed attempt (memoryValidation.ts, the
 *              EMBED_FAILED finding), including one that will retry, so this equals that finding's uncapped count.
 *   - waiting: `embedding_pending_at` set and not failed (an edited node that keeps its old vector is waiting).
 *   - indexed: neither of the above, and a stored vector exists (a truncated node counts: cor:rag:010:01).
 * A node with nothing to index is in none. Soft-deleted nodes are left out of all three. `waiting` and `indexed` also
 * leave out the nodes the queue never embeds, with the queue's own predicate (`embeddingEligibleSql`); `failed` does
 * NOT, because it must equal the validator's EMBED_FAILED count, which flags every live node that carries a failure
 * marker (a marker on a node the queue now skips is stale, and still a finding). A memory that is not indexed
 * (`memoryIsVectorIndexed`) is all zeros and its nodes are not scanned (disabling indexing clears the markers; a
 * stale one left on a memory that is not indexed is the one case where `failed` and the validator can differ).
 *
 * `lastError` is a CODE from a closed list, never the stored text: `embedding_error` is `String(err)` of whatever the
 * embedding attempt threw (the endpoint URL in "HTTP 502 from <url>", fetch and AWS messages, a database error that can
 * quote a statement), so it is not safe to hand on, even to a manager.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { embeddingEligibleSql } from '../../services/embedding/rawChat.js';
import { FRESH_PLAINTEXT_REQUIRED } from '../../services/embedding/obligation.js';

export const VECTOR_INDEX_ERROR_CODES = [
  'timeout',
  'http-4xx',
  'http-5xx',
  'dimension-mismatch',
  'encrypted-no-plaintext',
  'bad-response',
  'unknown',
] as const;
export type VectorIndexErrorCode = (typeof VECTOR_INDEX_ERROR_CODES)[number];

/** The code for a stored `embedding_error`. Anchored on the writers' own prefixes; anything else is `unknown`. */
export function vectorIndexErrorCode(stored: string | null | undefined): VectorIndexErrorCode | null {
  const text = stored?.trim();
  if (!text) return null;
  if (text === FRESH_PLAINTEXT_REQUIRED) return 'encrypted-no-plaintext';
  if (/^(?:\w+: )?EMBEDDING_DIMENSION_MISMATCH:/.test(text)) return 'dimension-mismatch';
  if (/^(?:\w+: )?EMBEDDING_REQUEST_FAILED: /.test(text)) {
    const rest = text.replace(/^(?:\w+: )?EMBEDDING_REQUEST_FAILED: /, '');
    if (/^query embed timed out after \d+ms$/.test(rest)) return 'timeout';
    const status = /^HTTP (\d{3}) from /.exec(rest)?.[1];
    if (status) return status.startsWith('4') ? 'http-4xx' : status.startsWith('5') ? 'http-5xx' : 'unknown';
    if (rest === 'response was not valid JSON' || rest === 'response had no recognizable embeddings' || rest === 'SageMaker response had no Body' || rest === 'unrecognized SageMaker Body shape') return 'bad-response';
  }
  return 'unknown';
}

export type VectorIndexHealth = {
  indexed: number;
  waiting: number;
  failed: number;
  lastError: VectorIndexErrorCode | null;
  lastErrorAt: Date | null;
};

const ZERO: VectorIndexHealth = { indexed: 0, waiting: 0, failed: 0, lastError: null, lastErrorAt: null };

type Row = { memory_id: string; indexed: bigint; waiting: bigint; failed: bigint; last_error: string | null; last_error_at: Date | null };

/**
 * ONE grouped statement for every memory in `memoryIds` (callers pass only INDEXED memories). The result has an entry
 * for each id, zeros when the memory has no eligible node.
 */
export async function loadVectorIndexHealth(
  db: Pick<PrismaClient, '$queryRaw'>,
  memoryIds: string[],
): Promise<Map<string, VectorIndexHealth>> {
  const out = new Map<string, VectorIndexHealth>(memoryIds.map((id) => [id, { ...ZERO }]));
  if (memoryIds.length === 0) return out;
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`
    WITH live AS (
      SELECT n.id, n.memory_id, n.embedding_pending_at, n.embedding_failed_at, n.embedding_error,
        ${embeddingEligibleSql('n')} AS eligible
      FROM nodes n
      WHERE n.memory_id = ANY(${memoryIds}::text[]) AND n.deleted_at IS NULL
    ),
    counts AS (
      SELECT l.memory_id,
        count(*) FILTER (WHERE l.eligible AND l.embedding_failed_at IS NULL AND l.embedding_pending_at IS NULL
          AND EXISTS (SELECT 1 FROM node_embeddings e WHERE e.node_id = l.id)) AS indexed,
        count(*) FILTER (WHERE l.eligible AND l.embedding_failed_at IS NULL AND l.embedding_pending_at IS NOT NULL) AS waiting,
        count(*) FILTER (WHERE l.embedding_failed_at IS NOT NULL) AS failed
      FROM live l GROUP BY l.memory_id
    ),
    last_failure AS (
      SELECT DISTINCT ON (l.memory_id) l.memory_id, l.embedding_error AS last_error, l.embedding_failed_at AS last_error_at
      FROM live l WHERE l.embedding_failed_at IS NOT NULL
      ORDER BY l.memory_id, l.embedding_failed_at DESC, l.id
    )
    SELECT c.memory_id, c.indexed, c.waiting, c.failed, f.last_error, f.last_error_at
    FROM counts c LEFT JOIN last_failure f ON f.memory_id = c.memory_id
  `);
  for (const r of rows) {
    out.set(r.memory_id, {
      indexed: Number(r.indexed),
      waiting: Number(r.waiting),
      failed: Number(r.failed),
      // A failed node with a blank message still failed: say `unknown`, not null.
      lastError: r.last_error_at ? (vectorIndexErrorCode(r.last_error) ?? 'unknown') : null,
      lastErrorAt: r.last_error_at,
    });
  }
  return out;
}
