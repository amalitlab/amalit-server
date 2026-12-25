import type { Prisma } from '../../../generated/prisma/index.js';

/**
 * Which nodes a hard delete removes, for {@link recordEdgeRemovals}: the named nodes, or every node of the named
 * memories (a whole-memory hard delete, #5839).
 */
export type HardDeletedNodes = { nodeIds: string[] } | { memoryIds: string[] };

/**
 * #2517 — writes one `NodeEdgeRemoval` per live edge that points INTO the hard-deleted nodes from a node outside
 * them, just before the hard delete cascades those edges away (hrn:node:hadronmemory.com:specs:cor:dmo:010:04, ruling
 * 0063). Governed edges are skipped (comment threads go with the target, cor:dmo:110:04; derived INCLUDE edges are not
 * recorded, cor:dmo:010:04) and so are edges already soft-deleted (they left the live graph earlier). A source that is
 * itself removed by the same delete gets none. Runs inside the delete's transaction, after every refusal.
 *
 * #5839: shared by the node hard delete (`nodeIds`) and the Agent purge, which removes whole system memories
 * (`memoryIds`: sources inside any of those memories go with them).
 */
export async function recordEdgeRemovals(
  tx: Prisma.TransactionClient,
  removed: HardDeletedNodes,
  removedBy: string | null,
): Promise<void> {
  const scope: Prisma.EdgeWhereInput = 'nodeIds' in removed
    ? { targetId: { in: removed.nodeIds }, sourceId: { notIn: removed.nodeIds } }
    : { target: { memoryId: { in: removed.memoryIds } }, source: { memoryId: { notIn: removed.memoryIds } } };
  if (('nodeIds' in removed ? removed.nodeIds : removed.memoryIds).length === 0) return;
  const edges = await tx.edge.findMany({
    where: {
      ...scope,
      // Governed edges are skipped: comment edges go with their threads, and a derived INCLUDE edge (#2040) is
      // not recorded (Vera, cor:dmo:010:04 Proposed: its tag stays in the source's content and reads as broken).
      governedKind: null,
      deletedAt: null,
    },
    select: {
      id: true, loc: true, name: true, targetId: true, sourceId: true,
      source: { select: { memoryId: true } },
      target: { select: { loc: true, memoryId: true } },
    },
  });
  if (edges.length === 0) return;
  await tx.nodeEdgeRemoval.createMany({
    data: edges.map((e) => ({
      sourceId: e.sourceId,
      memoryId: e.source.memoryId,
      edgeId: e.id,
      edgeLoc: e.loc,
      edgeName: e.name,
      targetId: e.targetId,
      targetMemoryId: e.target.memoryId,
      targetLoc: e.target.loc,
      reason: 'TARGET_HARD_DELETED',
      removedBy,
    })),
  });
}
