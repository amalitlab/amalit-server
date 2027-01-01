import type { Prisma } from '../../../generated/prisma/index.js';

/**
 * #2967 — the product order of a node's edges. An edge include with no `orderBy` follows
 * Postgres physical or plan order, so two reads of one node could differ byte for byte.
 *
 * - `EDGE_DISPLAY_ORDER`: every projection that lists edges (MCP node reads, GraphQL
 *   `Node.outgoingEdges` / `incomingEdges`), loc then id. Matches the edge-list order of
 *   cor:api:120:02; `id` makes it total. Used for incoming edges everywhere, since a priority
 *   compares edges of different sources.
 * - `EDGE_RUN_ORDER`: a source node resolving its OUTGOING edges for a run. cor:dmo:060:03 makes
 *   `Edge.priority` (lower first) the durable within-source resolution order, so run output
 *   resolves priority, then loc, then id.
 *
 * Both are functions returning fresh arrays because Prisma's `orderBy` type is mutable.
 */
export const edgeDisplayOrder = (): Prisma.EdgeOrderByWithRelationInput[] => [{ loc: 'asc' }, { id: 'asc' }];
export const edgeRunOrder = (): Prisma.EdgeOrderByWithRelationInput[] => [{ priority: 'asc' }, { loc: 'asc' }, { id: 'asc' }];

/**
 * #6483 — the outgoing edge rows a node read loads: every edge of the source with its `target`, in display order. The node
 * reads and the re-read after the `edgeSetSeq` marker (edgeSetMarkRead.ts) share it, so the edge list is the same whether or
 * not the marker is selected. A function for the same reason as above.
 */
export const outgoingEdgeRows = () => ({ include: { target: true as const }, orderBy: edgeDisplayOrder() });

/** An outgoing edge row as `outgoingEdgeRows()` loads it: the edge with its `target` (hadron-server#6996, item 2). */
export type OutgoingEdgeRow = Prisma.EdgeGetPayload<{ include: { target: true } }>;
