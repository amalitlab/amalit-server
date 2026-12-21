/**
 * #46 seam B: the edge tools: create (#183), update and delete (#835), moved out of `server.ts` with no change of
 * behavior. Thin over `addEdge` and the GraphQL edge resolvers, so the write gate, loc and condition validation and
 * revision behavior are the resolver's.
 *
 * `objectCtx` stays defined in `createMcpServerInstance`: the node tools and the object tools share it, so it arrives
 * through `deps` rather than being copied.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';
import { addEdge, describeEdgeUpdate, mcpReverseEdgeWarnings, type EdgeUpdateReadback } from '../../modules/core/mcp/edgeWriters.js';
import { attachedEdgeSetMark, sourceEdgeSetLine } from '../../modules/core/lib/edgeSetMark.js';
import { roleWriterRefusalText } from '../../modules/core/lib/nodeRoleWriters.js';
import { edgeUrn } from '../../modules/core/mcp/urnResolution.js';
import { renderReverseEdgeAdvice, takeReverseEdgeWarnings } from '../../modules/core/lib/reverseEdgeWarning.js';
import { unstorableTextText } from '../../shared/lib/unstorableTextInput.js';
import {
  SHAPE_HADRON_CREATE_EDGE,
  SHAPE_HADRON_UPDATE_EDGE,
  SHAPE_HADRON_DELETE_EDGE,
} from '../../modules/core/mcp/coreToolShapes.js';

export function registerEdgeTools(
  server: McpServer,
  deps: {
    auth: AuthContext;
    objectCtx: () => Context;
  },
): void {
  const { auth, objectCtx } = deps;

  // ── amalit_create_edge ───────────────────────────────────────────────────────────
  //
  // Issue #183 — amalit_update_node.edges replaces the full outgoing-edge set,
  // which means the only way to add a single edge to an existing node
  // without amalit_create_edge is to re-send EVERY existing edge plus the new
  // one. Easy to drop edges by accident. This tool fills that gap with
  // an idempotent single-edge insert that leaves all other edges alone.

  server.tool(
    'amalit_create_edge',
    'Add a single outgoing edge from one node to another. Non-destructive — leaves all other edges on the source node intact (unlike amalit_update_node, which replaces the full edge set). Idempotent: re-running the same edge at the same loc is a no-op (loc is the edge identity; omit it and the same source/target/name always derive the same loc). An occupied loc with different endpoints or metadata returns [edge_loc_conflict]. Both endpoints may be given as an ID-shape PK OR a fully-qualified node URN (hrn:node:<root>:<memory>:<loc>). Prefer the PK: it is immutable, so an edge created against it survives a later move/rename of the node, whereas a URN does not (#322). Both endpoints must already exist — use amalit_create_node first to create them. Cross-memory edges are supported, but the caller must have read access on the target memory.',
    SHAPE_HADRON_CREATE_EDGE,
    async ({ sourceUrn, targetUrn, name, loc, description, isRunnable, type }) => {
      const result = await addEdge({ sourceUrn, targetUrn, name, loc, description, isRunnable, type, auth });
      if ('error' in result) return refusalResult(result.error);
      return textResult(
        `Edge saved: ${result.edgeUrn}${result.name ? ` (${result.name})` : ''}\n  ${result.sourceUrn} → ${result.targetUrn}`
          + sourceEdgeSetLine(result.sourceEdgeSetSeq)
          + (result.reverseWarning ? `\n\nWarning [${result.reverseWarning.code}]: ${result.reverseWarning.text}\n  ${result.reverseWarning.edgeUrn}` : ''),
      );
    },
  );

  // ── amalit_update_edge / amalit_delete_edge (#835) ───────────────────────────
  //
  // GraphQL has had full edge CRUD since spec 037; MCP exposed only
  // amalit_create_edge. So an agent wanting to change ONE edge's name had
  // exactly one route: amalit_update_node(edges:), which REPLACES the node's
  // whole outgoing set — a whole-set overwrite to express a single-edge intent.
  // It returns "Node updated" and reports nothing about the edges it dropped.
  //
  // These are thin wrappers over the GraphQL resolvers (the delegate-don't-
  // reimplement rule in findings:node-write-surface-invariants), so the
  // memory-scoped write gate, loc validation, condition validation and
  // revision behavior are the resolver's, not a second copy.

  server.tool(
    'amalit_update_edge',
    'Change ONE existing edge\'s METADATA in place — its name, type, loc, description, runnability, routing priority, routing condition, or data. Non-destructive: every other edge on the source node is left alone. This is the tool to reach for when you want to relabel a single relationship; do NOT use amalit_update_node(edges:) for that, as it replaces the node\'s entire outgoing edge set and silently deletes the edges you did not re-supply. Only the fields you pass are changed; pass null to CLEAR a nullable field. This tool canNOT move an edge to a different source or target — endpoints are fixed at creation, so re-point a relationship by deleting the edge and creating a new one. The edge may be given as an ID-shape PK or a fully-qualified edge URN (hrn:edge:<root>:<memory>:<loc>).',
    SHAPE_HADRON_UPDATE_EDGE,
    async ({ edgeRef, name, loc, description, isRunnable, priority, condition, data, type }) => {
      try {
        const edge = await resolvers.Mutation.updateEdge(
          {},
          // Spread through as-is: `undefined` means "leave alone" and an
          // explicit `null` means "clear", which is exactly the contract
          // Mutation.updateEdge implements (`name !== undefined ? name ?? null`).
          { edgeRef, name, loc, description, isRunnable, priority, condition, data, type },
          objectCtx(),
        );
        const e = edge as EdgeUpdateReadback & { memoryId: string };
        // #6948: the resolver judged the rename's advice behind the GraphQL gate. MCP adds the explicit-ref memory read
        // (as amalit_create_edge does), which is only stricter: so when the resolver found any, look again behind it.
        const advice = takeReverseEdgeWarnings(edge as object).length
          ? await mcpReverseEdgeWarnings(auth, [edge as { sourceId: string; targetId: string; name: string | null; memoryId: string; loc: string }])
          : [];
        // #1057: echo what changed, read back from the STORED edge, not the
        // untouched name. A receipt that repeats a field you did not write
        // makes a correct write read as a no-op, and the next move is a retry.
        return textResult(
          `Edge updated: ${await edgeUrn(e.loc, e.memoryId)} — ${describeEdgeUpdate(
            { name, loc, description, isRunnable, priority, condition, data, type },
            e,
          )}` + sourceEdgeSetLine(attachedEdgeSetMark(edge as object))
            // #6948: a rename that gives the link a reverse twin warns, after the receipt.
            + renderReverseEdgeAdvice(advice),
        );
      } catch (err) {
        return roleWriterRefusalText(err) !== null ? refusalResult(roleWriterRefusalText(err) as string) : toolErrorResult(err, () => unstorableTextText(err) ?? String((err as Error)?.message ?? err), 'amalit_update_edge');
      }
    },
  );

  server.tool(
    'amalit_delete_edge',
    'Delete ONE edge. Non-destructive to everything else: the source and target nodes and all their other edges are untouched. Use this rather than amalit_update_node(edges:) with the edge omitted — that argument replaces the whole set and would delete the node\'s other edges too. The edge may be given as an ID-shape PK or a fully-qualified edge URN.',
    SHAPE_HADRON_DELETE_EDGE,
    async ({ edgeRef }) => {
      try {
        // #6049 (gate amendment): deleteEdge's door through removeEdge, which also answers the source's marker.
        const removed = await resolvers.Mutation.removeEdge({}, { edgeRef }, objectCtx());
        return textResult(`Edge deleted: ${edgeRef}` + sourceEdgeSetLine(removed.sourceEdgeSetSeq));
      } catch (err) {
        return roleWriterRefusalText(err) !== null ? refusalResult(roleWriterRefusalText(err) as string) : toolErrorResult(err, () => String((err as Error)?.message ?? err), 'amalit_delete_edge');
      }
    },
  );
}
