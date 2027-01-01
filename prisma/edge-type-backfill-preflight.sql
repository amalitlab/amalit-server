-- #721 slice 2 PRODUCTION PREFLIGHT (read-only; counts only, no names, locs or ids): what 20261221130000_edge_type_backfill
-- would change, by rule. One SELECT; run it with the session read-only, as in ops:alpha:prod-preflight-receipts mode A.
-- Expected side effects: a converted edge appends no revision to its source node; each converted source moves its edge
-- marker (converted_sources). Nothing is written to name, loc, loc_authored or priority.
WITH rn AS (
  SELECT e.id, e.source_id, e.type, e.priority, e.deleted_at, e.governed_kind,
         (e.name IS NOT NULL AND e.name <> '') AS named,
         CASE WHEN e.name IS NOT NULL AND e.name <> '' THEN e.name
              ELSE split_part(CASE WHEN starts_with(e.loc, n.loc || ':') THEN substr(e.loc, length(n.loc) + 2) ELSE e.loc END, ':', 1)
         END AS routing_name
  FROM edges e
  JOIN nodes n ON n.id = e.source_id
), r AS (
  SELECT rn.*,
         (rn.routing_name = 'next' OR starts_with(rn.routing_name, 'next.')) AS routes,
         (split_part(rn.routing_name, '.', 2) ~ '^[0-9]+$') AS has_index
  FROM rn
)
SELECT
  version() AS server_version,
  to_regclass('edges')::text AS edges_relation,
  (SELECT count(*) FROM edges) AS edges_total,
  count(*) FILTER (WHERE routes AND type = 'relation' AND governed_kind IS NULL) AS would_convert,
  count(*) FILTER (WHERE routes AND type = 'relation' AND governed_kind IS NULL AND named) AS would_convert_named,
  count(*) FILTER (WHERE routes AND type = 'relation' AND governed_kind IS NULL AND NOT named) AS would_convert_loc_derived,
  count(*) FILTER (WHERE routes AND type = 'relation' AND governed_kind IS NULL AND deleted_at IS NOT NULL) AS would_convert_soft_deleted,
  count(*) FILTER (WHERE routes AND type = 'relation' AND governed_kind IS NULL AND has_index) AS would_convert_with_index,
  count(*) FILTER (WHERE routes AND type = 'relation' AND governed_kind IS NULL AND priority <> 0) AS would_convert_priority_given,
  count(DISTINCT source_id) FILTER (WHERE routes AND type = 'relation' AND governed_kind IS NULL) AS converted_sources,
  count(*) FILTER (WHERE routes AND type <> 'relation') AS routing_name_explicit_type_kept,
  count(*) FILTER (WHERE routes AND governed_kind IS NOT NULL) AS routing_name_governed_skipped,
  count(*) FILTER (WHERE type <> 'relation') AS typed_edges_now
FROM r;
