-- #721 slice 2 (cor:dmo:060:03, QIC B, 2026-12-15): the routing edges become type 'next'; every other edge keeps the default
-- 'relation' and its name. An edge ROUTES when its routing name is 'next' or starts with 'next.' (D-MN-4), where the routing
-- name is `routingNameOf` in selectNextEdge.ts: the explicit name when it is non-empty, else the FIRST atom of the loc after
-- the source node's loc (so an unnamed edge whose loc is '<src>:next:<t>' routes too). The TypeScript twin is
-- `isRoutingEdgeName` / `routingNameIndex` (core/lib/edgeType.ts); edgeTypeBackfill721.test.ts runs both over the same names.
--
-- A routing edge whose priority is 0 and whose routing name carries a decimal index ('next.<index>[.…]', at most 2147483647)
-- takes the index as priority, so the order the name gave survives the name's retirement.
--
-- Only edges still on the default type are converted: a slice-1 writer may already have given an edge an explicit type, and an
-- explicit type wins. A governed (comment) edge is never touched (edges_governed_immutable). name, loc and loc_authored are NOT
-- written. No revision is appended to any source node; the edges UPDATE trigger moves each converted source's edge-set marker
-- (node_edge_marks), which is expected. Soft-deleted edges convert too, so a restore does not bring back a stale default.
--
-- The statement is idempotent (a second run finds no 'relation' routing edge) and has no refusing check: it cannot fail on
-- data (an index past INT4 is no priority). Rollback: prisma/edge-type-backfill-reverse.sql; the runner still reads names here.
WITH routed AS (
  SELECT e.id,
         CASE WHEN split_part(r.routing_name, '.', 2) ~ '^[0-9]+$'
              THEN CASE WHEN split_part(r.routing_name, '.', 2)::numeric <= 2147483647
                        THEN split_part(r.routing_name, '.', 2)::numeric::integer END
         END AS name_index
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
SET type = 'next',
    priority = CASE WHEN e.priority = 0 AND routed.name_index > 0 THEN routed.name_index ELSE e.priority END
FROM routed
WHERE e.id = routed.id;
