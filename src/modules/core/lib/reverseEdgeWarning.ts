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
    const edge = await db.edge.findFirst({
      where: { sourceId: targetId, targetId: sourceId, name, deletedAt: null,
        NOT: { memoryId: saved.memoryId, loc: saved.loc } },
      orderBy: [{ loc: 'asc' }, { id: 'asc' }],
      select: { id: true, memoryId: true, loc: true, memory: { select: { urn: true, deletedAt: true } } },
    });
    if (!edge || edge.memory.deletedAt || !await canRead(edge.id, edge.memoryId)) return null;
    return { code: REVERSE_EDGE_CODE, text: REVERSE_EDGE_TEXT, edgeUrn: safeEdgeUrnV2(edge.memory.urn, edge.loc) };
  } catch { return null; }
}

const collected = new WeakMap<object, Array<{ path: string } & ReverseEdgeWarning>>();
export function resetReverseEdgeWarnings(ctx: object): void { collected.delete(ctx); }
export function addReverseEdgeWarning(ctx: object, path: string, warning: ReverseEdgeWarning): void {
  const warnings = collected.get(ctx) ?? [];
  warnings.push({ path, ...warning });
  collected.set(ctx, warnings);
}
export function takeReverseEdgeWarnings(ctx: object, failed: ReadonlySet<string>) {
  const warnings = (collected.get(ctx) ?? []).filter(w => !failed.has(w.path));
  collected.delete(ctx);
  return warnings;
}
