-- #721 slice 2 ROLLBACK (run as the owner, by hand, only on a grant): the reverse of 20261221130000_edge_type_backfill.
-- Names are preserved, so the set is re-derivable: an edge goes back to 'relation' exactly where its type is 'next' AND its
-- routing name (the explicit name, else the first loc atom after the source loc) still routes. An edge a writer typed 'next'
-- on a name that does not route stays. The forward statement writes no priority, so nothing else needs undoing. The runner still reads names in slice 2, so routing is unchanged.
-- Roll the app back to the slice-1 image FIRST: while a slice-2 image still serves, its write-time shim keeps writing 'next' on a
-- bare routing name, and this statement would be undone by the next write.
WITH routed AS (
  SELECT e.id
  FROM edges e
  JOIN nodes n ON n.id = e.source_id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN e.name IS NOT NULL AND e.name <> '' THEN e.name
                ELSE split_part(CASE WHEN starts_with(e.loc, n.loc || ':') THEN substr(e.loc, length(n.loc) + 2) ELSE e.loc END, ':', 1)
           END AS routing_name
  ) r
  WHERE e.type = 'next'
    AND e.governed_kind IS NULL
    AND (r.routing_name = 'next' OR starts_with(r.routing_name, 'next.'))
)
UPDATE edges e
SET type = 'relation'
FROM routed
WHERE e.id = routed.id;
