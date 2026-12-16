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
        const page = await tx.edge.findMany({
          // This is the same memory-access filter used by edgeQueries.edge. The
          // per-edge gate below still rechecks the edge and both endpoints.
          where: { sourceId: targetId, targetId: sourceId, name, deletedAt: null,
            memoryId: { in: readable }, NOT: { memoryId: saved.memoryId, loc: saved.loc },
            ...(after ? { OR: [{ loc: { gt: after.loc } }, { loc: after.loc, id: { gt: after.id } }] } : {}) },
          orderBy: [{ loc: 'asc' }, { id: 'asc' }], take: 64,
          select: { id: true, memoryId: true, loc: true, memory: { select: { urn: true, deletedAt: true } } },
        });
        for (const edge of page) {
          if (Date.now() >= deadline) throw new Error('advisory budget');
          if (edge.memory.deletedAt || !await canRead(tx, edge.id, edge.memoryId)) continue;
          return { code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, edgeUrn: safeEdgeUrnV2(edge.memory.urn, edge.loc) };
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
