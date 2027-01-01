/**
 * What a memory inherits, as `core`'s node reads ask it (#6153; cor:dmo:050:14).
 *
 * An Agent that extends another reads its base's nodes in its own system memory. Which memory inherits from which is
 * the Agent side's to say; `core` asks it through the slot `memoryInheritance` (`../needs.ts`, "What a memory
 * inherits") and, where nothing fills the slot, reads exactly the requested memories' own nodes. Each function here is
 * one member of the slot's record, asked on the client the read holds. `markInherited` is `core`'s own: it stamps rows
 * from a scope it was handed and asks nobody.
 */
import {
  coreNeeds, type InheritanceReader, type InheritedEdge, type InheritedEdgeEnds, type InheritedEdgesAsk, type InheritedEdgesReader, type MemoryInheritance,
} from '../needs.js';
import type { EffectiveScope, InheritedFrom } from './inheritedFrom.js';

const inheritance = (): MemoryInheritance => coreNeeds.use('memoryInheritance')();

/** The read scope of `memoryIds` with what they inherit. The caller must already have gated `memoryIds`. */
export function effectiveScope(db: InheritanceReader, memoryIds: string[]): Promise<EffectiveScope> {
  return inheritance().effectiveScope(db, memoryIds);
}

/** The node `memoryId` inherits at `loc`, or null: it holds its own node there, or none passes down. */
export function inheritedNodeAtLoc(
  db: InheritanceReader,
  memoryId: string,
  loc: string,
): Promise<{ id: string; memoryId: string; inheritedFrom: InheritedFrom } | null> {
  return inheritance().inheritedNodeAtLoc(db, memoryId, loc);
}

/** Re-check rows a listing fetched through `scope`: the ones that are, now, still part of it. Order kept. */
export function retainEffective<T extends { id: string; memoryId: string; role?: string | null }>(
  db: InheritanceReader,
  rows: T[],
  scope: EffectiveScope,
): Promise<T[]> {
  return inheritance().retainEffective(db, rows, scope);
}

/** Is `row`, as read, still the node its child passes down at its loc? */
export function stillInherited(db: InheritanceReader, from: InheritedFrom, row: { id: string; loc: string; role?: string | null }): Promise<boolean> {
  return inheritance().stillInherited(db, from, row);
}

/** An inherited node's edges in one direction, resolved through the child it was read through. */
export function inheritedEdges(db: InheritedEdgesReader, ask: InheritedEdgesAsk<'identity'>): Promise<InheritedEdge<'identity'>[]>;
export function inheritedEdges(db: InheritedEdgesReader, ask: InheritedEdgesAsk<'whole'>): Promise<InheritedEdge<'whole'>[]>;
export function inheritedEdges(db: InheritedEdgesReader, ask: InheritedEdgesAsk<'named'>): Promise<InheritedEdge<'named'>[]>;
export function inheritedEdges(db: InheritedEdgesReader, ask: InheritedEdgesAsk): Promise<InheritedEdge<keyof InheritedEdgeEnds>[]> {
  return inheritance().inheritedEdges(db, ask);
}

/**
 * Is the endpoint `row` of an inherited node's edge, as read just now, still the node the child `via` shows at the loc it
 * was `selected` at? The selection and this read are separate queries, so a write can land between them. A selected node
 * that was inherited must still pass down (the slot's `stillInherited`); one that was the child's own must still be the
 * live node of `via` at its loc, which is `core`'s own to read.
 *
 * #6898: `core`'s form of `platform`'s `servedEndpointInEffect`, for `Edge.source` and `Edge.target`. The answers are the
 * same: what `platform` finds at a loc is the memory's own live node first, so its id is `row`'s exactly when this read's
 * is (`src/composition/test/coreTypeResolvers6898.test.ts` compares the two).
 */
export async function inheritedEndpointInEffect(
  db: InheritanceReader,
  via: string,
  selected: { id: string; memoryId: string; loc: string; inheritedFrom?: InheritedFrom },
  row: { id: string; memoryId: string; loc: string; role?: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  if (row.deletedAt || row.id !== selected.id || row.memoryId !== selected.memoryId || row.loc !== selected.loc) return false;
  if (selected.inheritedFrom) return stillInherited(db, selected.inheritedFrom, row);
  // At most one row can match: a memory holds one node per loc (`@@unique([loc, memoryId])` on `Node`), so no order is needed.
  const own = await db.node.findFirst({ where: { memoryId: via, loc: selected.loc, deletedAt: null }, select: { id: true } });
  return own?.id === row.id;
}

/**
 * Stamp `inheritedFrom` on rows read through {@link effectiveScope}: a row
 * from one of its added base memories is inherited and names that base. Rows
 * already stamped, and rows from the requested memories, are left alone.
 * (#6153: moved down from `platform/lib/effectiveSystemMemory.ts`, body unchanged.)
 */
export function markInherited<T extends { memoryId: string }>(
  rows: readonly T[],
  inheritedFrom: ReadonlyMap<string, InheritedFrom>,
): void {
  if (inheritedFrom.size === 0) return;
  for (const row of rows) {
    const from = inheritedFrom.get(row.memoryId);
    if (from && !(row as { inheritedFrom?: InheritedFrom }).inheritedFrom) {
      (row as T & { inheritedFrom?: InheritedFrom }).inheritedFrom = from;
    }
  }
}
