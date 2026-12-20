import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { safeEdgeUrnV2 } from '../../../shared/lib/urnEmit.js';

export const REVERSE_EDGE_CODE = 'edge.create.reverse-exists';
export const REVERSE_EDGE_TEXT = 'A link with the same name already points in the opposite direction.';
export type ReverseEdgeWarning = { code: typeof REVERSE_EDGE_CODE; text: string; edgeUrn: string };

/** Bound a post-commit read: an unavailable or timed-out gate never fails the write (cor:agt:110:02 rule 7). */
export const REVERSE_EDGE_READ_TIMEOUT_MS = 4000;
export const REVERSE_EDGE_MAX_WAIT_MS = 1000;
export async function reverseEdgeWarning(
  db: PrismaClient, sourceId: string, targetId: string, name: string | null | undefined,
  saved: { memoryId: string; loc: string },
  readableMemories: (tx: Prisma.TransactionClient) => Promise<string[]>,
  canRead: (tx: Prisma.TransactionClient, edgeId: string, memoryId: string) => Promise<boolean>,
): Promise<ReverseEdgeWarning | null> {
  if (!name) return null;
  try {
    return await db.$transaction(async tx => {
      // Each SQL statement and the entire advisory transaction have a deadline.
      // The timeout can omit advice; it cannot change the already committed write.
      await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
      const readable = await readableMemories(tx);
      if (!readable.length) return null;
      const deadline = Date.now() + 3000;
      let after: { loc: string; id: string } | undefined;
      for (;;) {
        if (Date.now() >= deadline) throw new Error('advisory budget');
        // The readable set travels as ONE array parameter: Postgres caps bind parameters at 32,767, and an
        // `IN (...)` list spends one per id. One ordered query keeps "the first by loc" over the whole set (#7342).
        const page = await tx.$queryRaw<{ id: string; memoryId: string; loc: string; urn: string; deletedAt: Date | null }[]>`
          SELECT e.id, e.memory_id AS "memoryId", e.loc, m.urn, m.deleted_at AS "deletedAt"
          FROM edges e JOIN memories m ON m.id = e.memory_id
          WHERE e.source_id = ${targetId} AND e.target_id = ${sourceId} AND e.name = ${name} AND e.deleted_at IS NULL
            AND e.memory_id = ANY(${readable}::text[])
            AND NOT (e.memory_id = ${saved.memoryId} AND e.loc = ${saved.loc})
            AND (${after ? after.loc : null}::text IS NULL OR (e.loc, e.id) > (${after ? after.loc : null}::text, ${after ? after.id : null}::text))
          ORDER BY e.loc ASC, e.id ASC LIMIT 64`;
        for (const edge of page) {
          if (Date.now() >= deadline) throw new Error('advisory budget');
          if (edge.deletedAt || !await canRead(tx, edge.id, edge.memoryId)) continue;
          return { code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, edgeUrn: safeEdgeUrnV2(edge.urn, edge.loc) };
        }
        if (page.length < 64) return null;
        const last = page[page.length - 1];
        after = { id: last.id, loc: last.loc };
      }
    }, { maxWait: REVERSE_EDGE_MAX_WAIT_MS, timeout: REVERSE_EDGE_READ_TIMEOUT_MS });
  } catch {
    // Fixed structured event only: never put errors or inaccessible addresses in logs.
    console.warn(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
    return null;
  }
}

// Key advice by the returned edge object, never a reusable caller context.
const results = new WeakMap<object, ReverseEdgeWarning>();
export function attachReverseEdgeWarning(result: object, warning: ReverseEdgeWarning): void {
  results.set(result, warning);
}
export function takeReverseEdgeWarning(result: object): ReverseEdgeWarning | undefined {
  const warning = results.get(result);
  results.delete(result);
  return warning;
}
