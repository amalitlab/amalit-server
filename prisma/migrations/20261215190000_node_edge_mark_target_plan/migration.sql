-- #6720: the two per-row triggers on nodes that keep the edge-set marker (#6049) read only the changed node's incoming edges.
-- With old or missing statistics, the first version could start from every node of the memory, once per changed row, so a bulk
-- node delete took time quadratic in the memory. The same rows are recorded as before; the triggers themselves are unchanged.
--
-- SET enable_seqscan = off holds for each function's own statements, not for the session. PL/pgSQL keeps a plan for the session, and
-- one made while nodes and edges were nearly empty would scan both in full for every changed row. Not covered: the foreign-key
-- cascade on edges keeps a plan of its own in the same way.
--
-- prod-preflight: not required. Two functions are replaced; no row is read or written and no table changes.
-- expand-safe: the previous image runs against this schema (the same functions, the same signatures, the same results).
-- Rollback: a migration that restores both functions as 20261214170000_node_edge_marks defines them.
--
-- The text is prisma/node-edge-mark-invariants.sql's (pinned by edgeMarkPlan6720.test.ts).

CREATE OR REPLACE FUNCTION hadron_node_edge_mark_before_target_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  INSERT INTO public.node_edge_mark_pending (tx_id, node_id)
  WITH e AS MATERIALIZED (SELECT source_id, memory_id FROM public.edges WHERE target_id = OLD.id)
  SELECT DISTINCT pg_current_xact_id()::text::bigint, e.source_id FROM e
  WHERE e.memory_id = OLD.memory_id AND e.source_id <> OLD.id
    AND (SELECT n.memory_id FROM public.nodes n WHERE n.id = e.source_id) = OLD.memory_id
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;

CREATE OR REPLACE FUNCTION hadron_node_edge_mark_after_target_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  INSERT INTO public.node_edge_mark_pending (tx_id, node_id)
  WITH e AS MATERIALIZED (SELECT source_id, memory_id FROM public.edges WHERE target_id = NEW.id)
  SELECT DISTINCT pg_current_xact_id()::text::bigint, e.source_id FROM e
  WHERE e.memory_id IN (OLD.memory_id, NEW.memory_id) AND e.source_id <> NEW.id
    AND (SELECT n.memory_id FROM public.nodes n WHERE n.id = e.source_id) = e.memory_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
