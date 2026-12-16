import type { PrismaClient } from '../../../generated/prisma/index.js';
import { safeEdgeUrnV2 } from '../../../shared/lib/urnEmit.js';

export const REVERSE_EDGE_CODE = 'edge.create.reverse-exists';
export const REVERSE_EDGE_TEXT = 'A link with the same name already points in the opposite direction.';
export type ReverseEdgeWarning = { code: typeof REVERSE_EDGE_CODE; text: string; edgeUrn: string };

/** Advice only: omit it if the read cannot be completed, never fail a committed write. */
export async function reverseEdgeWarning(
  db: PrismaClient, sourceId: string, targetId: string, name: string | null | undefined,
  saved: { memoryId: string; loc: string }, canRead: (edgeId: string, memoryId: string) => Promise<boolean>,
): Promise<ReverseEdgeWarning | null> {
  if (!name) return null;
  try {
    // A caller may see a later match even when an earlier match is hidden.
    // Page instead of materializing an unbounded edge set. Seek by values so a
    // concurrent deletion of the previous row cannot invalidate the cursor.
    let after: { loc: string; id: string } | undefined;
    for (;;) {
      const page = await db.edge.findMany({
        where: { sourceId: targetId, targetId: sourceId, name, deletedAt: null,
          NOT: { memoryId: saved.memoryId, loc: saved.loc },
          ...(after ? { OR: [{ loc: { gt: after.loc } }, { loc: after.loc, id: { gt: after.id } }] } : {}) },
        orderBy: [{ loc: 'asc' }, { id: 'asc' }], take: 64,
        select: { id: true, memoryId: true, loc: true, memory: { select: { urn: true, deletedAt: true } } },
      });
      for (const edge of page) {
        if (edge.memory.deletedAt || !await canRead(edge.id, edge.memoryId)) continue;
        return { code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, edgeUrn: safeEdgeUrnV2(edge.memory.urn, edge.loc) };
      }
      if (page.length < 64) return null;
      const last = page[page.length - 1];
      after = { id: last.id, loc: last.loc };
    }
  } catch {
    // Fixed text only: never put database errors or inaccessible addresses in logs.
    console.warn('edge.create.reverse-exists: advisory lookup unavailable');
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
