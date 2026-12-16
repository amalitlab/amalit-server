-- #6795: the three statement triggers on edges that keep the edge-set marker (#6049) look up each changed edge's source and
-- target by primary key. They joined the transition table to nodes twice, and PL/pgSQL keeps a plan for the session: one made
-- for a one-row statement while nodes was last analyzed at about one row read all of nodes once per edge (40,000 edges: 33 to
-- 49 s; a cleanDb over 100 s in CI). The update function also joined old_rows to new_rows, which such a plan did in a nested
-- loop; it now pairs them by grouping on id. The same rows are recorded as before; the triggers themselves are unchanged.
--
-- SET enable_seqscan = off holds for each function's own statements, not for the session (as on the two functions on nodes,
-- 20261215190000_node_edge_mark_target_plan). Not covered: the foreign-key checks and cascades on edges keep plans of their own.
--
-- prod-preflight: not required. Three functions are replaced; no row is read or written and no table changes.
-- expand-safe: the previous image runs against this schema (the same functions, the same signatures, the same results).
-- Rollback: a migration that restores the three functions as 20261214170000_node_edge_marks defines them.
--
-- The text is prisma/node-edge-mark-invariants.sql's (pinned by edgeMarkPlan6720.test.ts).

CREATE OR REPLACE FUNCTION hadron_node_edge_mark_after_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  INSERT INTO public.node_edge_mark_pending (tx_id, node_id)
  WITH e AS MATERIALIZED (SELECT DISTINCT source_id, target_id, memory_id FROM new_rows)
  SELECT DISTINCT pg_current_xact_id()::text::bigint, e.source_id FROM e
  WHERE (SELECT n.memory_id FROM public.nodes n WHERE n.id = e.source_id) = e.memory_id
    AND (SELECT t.memory_id FROM public.nodes t WHERE t.id = e.target_id) = e.memory_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

-- A node hard-deleted by this very statement (an edge removed by its cascade) is no longer found, so nothing is recorded
-- for it here; a deleted same-memory target is counted by hadron_node_edge_mark_before_target_delete.
CREATE OR REPLACE FUNCTION hadron_node_edge_mark_after_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  INSERT INTO public.node_edge_mark_pending (tx_id, node_id)
  WITH e AS MATERIALIZED (SELECT DISTINCT source_id, target_id, memory_id FROM old_rows)
  SELECT DISTINCT pg_current_xact_id()::text::bigint, e.source_id FROM e
  WHERE (SELECT n.memory_id FROM public.nodes n WHERE n.id = e.source_id) = e.memory_id
    AND (SELECT t.memory_id FROM public.nodes t WHERE t.id = e.target_id) = e.memory_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

-- Both sides: an update can move an edge to another source, or rehome it between memories (a node move or a merge).
-- The second query pairs each row's old and new version by grouping on id rather than by joining the two transition
-- tables: an aggregate is hashed or sorted, where a kept join plan made for one row was a nested loop over both.
CREATE OR REPLACE FUNCTION hadron_node_edge_mark_after_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  INSERT INTO public.node_edge_mark_pending (tx_id, node_id)
  WITH e AS MATERIALIZED (SELECT source_id, target_id, memory_id FROM old_rows UNION SELECT source_id, target_id, memory_id FROM new_rows)
  SELECT DISTINCT pg_current_xact_id()::text::bigint, e.source_id FROM e
  WHERE (SELECT n.memory_id FROM public.nodes n WHERE n.id = e.source_id) = e.memory_id
    AND (SELECT t.memory_id FROM public.nodes t WHERE t.id = e.target_id) = e.memory_id
  ON CONFLICT DO NOTHING;
  -- A row rehomed into its source's memory (the source node moved, or a merge): a write to the node itself, which its
  -- reader sees anyway, so it counts whatever memory the target is in. A row whose id changed has no pair, as in a join.
  INSERT INTO public.node_edge_mark_pending (tx_id, node_id)
  WITH r AS MATERIALIZED (
    SELECT max(v.source_id) FILTER (WHERE v.is_new) AS source_id, max(v.memory_id) FILTER (WHERE v.is_new) AS memory_id
    FROM (SELECT id, source_id, memory_id, true AS is_new FROM new_rows
          UNION ALL SELECT id, source_id, memory_id, false FROM old_rows) v
    GROUP BY v.id
    HAVING count(*) = 2
       AND max(v.memory_id) FILTER (WHERE v.is_new) IS DISTINCT FROM max(v.memory_id) FILTER (WHERE NOT v.is_new)
  )
  SELECT DISTINCT pg_current_xact_id()::text::bigint, r.source_id FROM r
  WHERE (SELECT n.memory_id FROM public.nodes n WHERE n.id = r.source_id) = r.memory_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
