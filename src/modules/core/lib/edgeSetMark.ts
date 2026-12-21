/**
 * hadron-server#6049 — a node's edge-set freshness marker (`node_edge_marks`, kept by the triggers in
 * prisma/node-edge-mark-invariants.sql).
 *
 * Contract (the #6049 gate, amended for `removeEdge` in chat #174715):
 * - Every committed transaction that writes a node's OUTGOING edges held in the node's own memory advances the node's
 *   marker by one; nothing else moves it. It is a separate counter, never `Node.revision` (rulings 0149 / 0198,
 *   hrn:node:hadronmemory.com:specs:cor:dmo:060:04), and only goes forward.
 * - A client compares the marker an edge save returned with the one on a node read it holds: a node read whose marker is
 *   at least as large includes that save.
 * - The value an edge save returns is the one its OWN transaction left ({@link settleEdgeSetMark}), never a later read.
 *
 * A write records the node as pending and the marker moves when the transaction commits (in node order, so no marker row
 * is held while the transaction takes other locks). A door that must return its value folds its own pending rows first,
 * as its last database step: from there to its commit it holds the node's marker row, so the value it read is the value
 * that commits, and no other transaction can commit a value in between.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';

type Tx = Prisma.TransactionClient;
type Reader = Pick<PrismaClient, '$queryRaw'> | Pick<Tx, '$queryRaw'>;

/**
 * Fold this transaction's pending marker writes now, then read the marker of `sourceId` as this transaction leaves it.
 * Call it as the door's LAST statement in its transaction, after the edge write.
 *
 * Null when the edge the door wrote is not counted for its source: the source is gone, the edge is held in a memory other
 * than the source's (`edgeMemoryId`), or its target is in another memory or gone (`targetId`), none of which the marker
 * counts (the gate's scope and its acceptance 5: a reader who cannot list the target's memory must not see the marker
 * move). A client given null keeps re-reading the edges, which is the safe side.
 */
export async function settleEdgeSetMark(tx: Tx, sourceId: string, edgeMemoryId: string, targetId: string): Promise<number | null> {
  // Fires the deferred fold for every pending row this transaction holds, then restores the default, so a later write in
  // the same transaction (none, at the doors that call this) would still be folded at commit.
  await tx.$executeRaw`SET CONSTRAINTS node_edge_mark_pending_fold IMMEDIATE`;
  await tx.$executeRaw`SET CONSTRAINTS node_edge_mark_pending_fold DEFERRED`;
  const [row] = await tx.$queryRaw<Array<{ memory_id: string; target_memory_id: string | null; seq: number | null }>>`
    SELECT n.memory_id, t.memory_id AS target_memory_id, m.seq
    FROM nodes n LEFT JOIN nodes t ON t.id = ${targetId} LEFT JOIN node_edge_marks m ON m.node_id = n.id
    WHERE n.id = ${sourceId}`;
  if (!row || row.memory_id !== edgeMemoryId || row.target_memory_id !== row.memory_id) return null;
  return row.seq ?? 0;
}

/**
 * The marker rows of the nodes of these memories, for a purge (#6592). `node_edge_marks` has no foreign key to `nodes`
 * (#6483), so no cascade removes them: a purge deletes them itself, BEFORE it removes the nodes. With the row gone the
 * node's delete records nothing, and the fold at commit finds no node to start a new row for.
 */
export async function countEdgeSetMarksOfMemory(tx: Tx, memoryId: string): Promise<number> {
  const [row] = await tx.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM node_edge_marks m JOIN nodes n ON n.id = m.node_id WHERE n.memory_id = ${memoryId}`;
  return row!.count;
}

export async function deleteEdgeSetMarksOfMemories(tx: Tx, memoryIds: string[]): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM node_edge_marks m USING nodes n WHERE n.id = m.node_id AND n.memory_id = ANY(${memoryIds}::text[])`;
}

/** The committed marker of each of `nodeIds` (0 for a node with no recorded edge write). No access check: callers gate. */
export async function readEdgeSetMarks(db: Reader, nodeIds: string[]): Promise<Map<string, number>> {
  if (nodeIds.length === 0) return new Map();
  const rows = await (db as Pick<PrismaClient, '$queryRaw'>).$queryRaw<Array<{ node_id: string; seq: number }>>`
    SELECT node_id, seq FROM node_edge_marks WHERE node_id = ANY(${nodeIds}::text[])`;
  const byId = new Map(nodeIds.map((id) => [id, 0]));
  for (const r of rows) byId.set(r.node_id, r.seq);
  return byId;
}

/**
 * The marker an edge save returned, carried on the Edge object the door hands back, so `Edge.sourceEdgeSetSeq` answers it
 * for that object only and null on every other Edge read.
 */
const savedMarks = new WeakMap<object, number | null>();
export function attachEdgeSetMark<T extends object>(edge: T, seq: number | null): T {
  savedMarks.set(edge, seq);
  return edge;
}
export function attachedEdgeSetMark(edge: object): number | null {
  return savedMarks.get(edge) ?? null;
}

/** The MCP edge tools' receipt line for the marker their save left (#6049, MCP parity); empty when there is none. */
export function sourceEdgeSetLine(seq: number | null | undefined): string {
  return seq == null ? '' : `\n  Source edge set: ${seq}`;
}
