/**
 * #437 — normalize the shared findNodes page BEFORE any retrieval path uses it.
 * Public GraphQL/MCP inputs are integers; the finite/truncation guards also
 * cover internal callers that bypass those schemas. Limit bounds hydration,
 * not graph expansion or the independent vector candidate window. Offset has
 * no ceiling: lowering a requested page would silently return an earlier one.
 */
export function normalizeFindNodesPaging(limit?: number | null, offset?: number | null) {
  return {
    limit: limit == null || !Number.isFinite(limit) ? 20 : Math.min(200, Math.max(1, Math.trunc(limit))),
    offset: offset == null || !Number.isFinite(offset) ? 0 : Math.max(0, Math.trunc(offset)),
  };
}

/**
 * The largest `offset` a node-listing tool takes over MCP (#7217, #8602; amalit-server#8635 item 4): the GraphQL Int
 * bound, so one paging rule holds on every transport (past the database's bigint an OFFSET is an internal error).
 * `amalit_find_nodes` and `amalit_list_nodes` both hold it, with {@link offsetPastBoundRefusal}'s text.
 */
export const MAX_NODES_OFFSET = 2147483647;

/**
 * The refusal text for an offset past {@link MAX_NODES_OFFSET}, or null within it. The tools' zod shapes do not bound
 * `offset`, so this line, not the SDK's schema text, is what a client sees on every path.
 */
export function offsetPastBoundRefusal(offset: number | null | undefined): string | null {
  return typeof offset === 'number' && offset > MAX_NODES_OFFSET
    ? `offset must be at most ${MAX_NODES_OFFSET} (the GraphQL Int bound, one paging rule on every transport).`
    : null;
}
