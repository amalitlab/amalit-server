-- #721 slice 2 (cor:dmo:060:03, QIC B, 2026-12-15): the routing edges become type 'next'; every other edge keeps the default
-- 'relation' and its name. An edge ROUTES when its routing name is 'next' or starts with 'next.' (D-MN-4), where the routing
-- name is `routingNameOf` in selectNextEdge.ts: the explicit name when it is non-empty, else the FIRST atom of the loc after
-- the source node's loc (so an unnamed edge whose loc is '<src>:next:<t>' routes too). The TypeScript twin is
-- `isRoutingEdgeName` (core/lib/edgeType.ts); edgeTypeBackfill721.test.ts runs both over the same names.
--
-- PRIORITY IS NOT TOUCHED (Bill's ruling on #721, option A): the runner sorts priority, then name index, then loc, so copying a
-- name index into priority would put a bare 'next' (priority 0) before 'next.1' and 'next.2'. Slice 4's migration does the
-- one-shot priority conversion, source by source, once the runner stops reading names.
--
-- Only edges still on the default type are converted: a slice-1 writer may already have given an edge an explicit type, and an
-- explicit type wins. A governed (comment) edge is never touched (edges_governed_immutable). name, loc, loc_authored and
-- priority are NOT written. No revision is appended to any source node; the edges UPDATE trigger moves each converted source's
-- edge-set marker (node_edge_marks), which is expected. Soft-deleted edges convert too, so a restore does not bring back a
-- stale default.
--
-- The statement is idempotent (a second run finds no 'relation' routing edge) and has no refusing check: it cannot fail on
-- data. Rollback: prisma/edge-type-backfill-reverse.sql; the runner still reads names here.
WITH routed AS (
  SELECT e.id
  FROM edges e
  JOIN nodes n ON n.id = e.source_id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN e.name IS NOT NULL AND e.name <> '' THEN e.name
                ELSE split_part(CASE WHEN starts_with(e.loc, n.loc || ':') THEN substr(e.loc, length(n.loc) + 2) ELSE e.loc END, ':', 1)
           END AS routing_name
  ) r
  WHERE e.type = 'relation'
    AND e.governed_kind IS NULL
    AND (r.routing_name = 'next' OR starts_with(r.routing_name, 'next.'))
)
UPDATE edges e
SET type = 'next'
FROM routed
WHERE e.id = routed.id;
