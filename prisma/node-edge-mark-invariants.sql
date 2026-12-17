-- #6049: a node's edge-set freshness marker, kept by triggers on edges, so ONE mechanism covers every edge writer.
-- Prisma can model neither the functions nor the triggers. One source, shared with migrations 20261214170000_node_edge_marks
-- (all of it), 20261215190000_node_edge_mark_target_plan (the two functions on nodes, rewritten by #6720) and
-- 20261216010000_node_edge_mark_edges_plan (the three functions on edges, rewritten by #6795); each object matches the
-- newest migration that defines it (pinned by edgeMarkPlan6720.test.ts). Idempotent.
--
-- Scope (the hadron-server#6049 gate): a node's OUTGOING edges held in the node's own memory. An edge row counts for its
-- source node when the row, before or after the write, is held in the memory the source node is in AND its target node is
-- in that memory too. An incoming edge, one held in another memory, or one to a target in another memory never moves the
-- marker: the first two can be written from a memory the node's reader cannot read, and the edge list hides the third
-- from a reader who cannot list the target's memory (gate acceptance 5, SEC10 P2-1 at b04267ed). The hard delete of a
-- same-memory target counts through a BEFORE DELETE trigger on nodes: when the edges' own cascade fires, the target row is
-- already gone and cannot be joined. A target's soft-delete, restore, or move into or out of the source's memory changes the
-- visible list too and counts through an AFTER UPDATE trigger on nodes (LOCAL F1 at ffb0c0fc).
--
-- A write inserts (transaction, node) into node_edge_mark_pending and nothing else; a DEFERRED constraint trigger folds the
-- transaction's own rows into node_edge_marks at COMMIT, in node_id order, one step per node (the #5078 pattern: locking
-- the marker in the write itself would hold it while the transaction goes on to take other locks). So a marker read after
-- a commit counts that commit, and two commits that wrote one node's edges get two different, ordered values.

-- The three functions on edges look up each changed edge's source and target by primary key, in scalar subqueries over a
-- MATERIALIZED list, with enable_seqscan off, for the reason given at the two functions on nodes below (#6795). As joins of
-- the transition table to nodes, a plan PL/pgSQL kept from a one-row statement read all of nodes once per edge.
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

-- The hard delete of an edge's target, before the row goes: its same-memory sources' edge sets lose that edge in the
-- cascade, where the target can no longer be joined. A source deleted in the same statement folds to nothing.
--
-- The query is written to start from the changed row's own incoming edges (edges_target_id_idx) and to read each source by
-- primary key, hence the MATERIALIZED list and the scalar lookup (#6720). As a join that also filtered nodes.memory_id, old
-- statistics could make it start from every node of the memory, once per changed row. enable_seqscan is off because PL/pgSQL
-- keeps a plan for the session, and one made while the tables were nearly empty scanned both in full for every changed row.
-- Neither is a guarantee by Postgres: edgeMarkPlan6720.test.ts bounds the rows read in the states that went wrong.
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

-- A same-memory target soft-deleted or restored, or moved into or out of a source's memory: the source's visible outgoing
-- list gains or loses that edge (a node read hides a soft-deleted target, and the scope counts same-memory targets only),
-- so each source held in the memory the target leaves or joins counts. A source in any other memory does not (acceptance 5).
-- The query has the shape of the one above, for the same reason. The source is compared with the EDGE's memory, not with either
-- of the two: an edge held in one of them whose source is in the other is held outside its source's memory and never counts.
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

CREATE OR REPLACE FUNCTION hadron_node_edge_mark_fold() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE d record;
BEGIN
  -- One event per pending row; the first one folds them all, the rest find their row gone.
  PERFORM 1 FROM public.node_edge_mark_pending WHERE tx_id = NEW.tx_id AND node_id = NEW.node_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  FOR d IN
    WITH mine AS (
      DELETE FROM public.node_edge_mark_pending WHERE tx_id = NEW.tx_id RETURNING node_id
    )
    SELECT node_id FROM mine ORDER BY node_id
  LOOP
    UPDATE public.node_edge_marks SET seq = seq + 1 WHERE node_id = d.node_id;
    IF NOT FOUND THEN
      -- The node's first recorded edge write, or a node hard-deleted later in this transaction (it must stay without a row).
      INSERT INTO public.node_edge_marks (node_id, seq)
      SELECT n.id, 1 FROM public.nodes n WHERE n.id = d.node_id
      ON CONFLICT (node_id) DO UPDATE SET seq = node_edge_marks.seq + 1;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS node_edge_mark_insert ON edges;
CREATE TRIGGER node_edge_mark_insert AFTER INSERT ON edges
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION hadron_node_edge_mark_after_insert();

DROP TRIGGER IF EXISTS node_edge_mark_delete ON edges;
CREATE TRIGGER node_edge_mark_delete AFTER DELETE ON edges
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION hadron_node_edge_mark_after_delete();

DROP TRIGGER IF EXISTS node_edge_mark_update ON edges;
CREATE TRIGGER node_edge_mark_update AFTER UPDATE ON edges
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION hadron_node_edge_mark_after_update();

DROP TRIGGER IF EXISTS node_edge_mark_target_delete ON nodes;
CREATE TRIGGER node_edge_mark_target_delete BEFORE DELETE ON nodes
  FOR EACH ROW EXECUTE FUNCTION hadron_node_edge_mark_before_target_delete();

DROP TRIGGER IF EXISTS node_edge_mark_target_update ON nodes;
CREATE TRIGGER node_edge_mark_target_update AFTER UPDATE OF deleted_at, memory_id ON nodes
  FOR EACH ROW WHEN ((OLD.deleted_at IS NULL) IS DISTINCT FROM (NEW.deleted_at IS NULL) OR OLD.memory_id IS DISTINCT FROM NEW.memory_id)
  EXECUTE FUNCTION hadron_node_edge_mark_after_target_update();

DROP TRIGGER IF EXISTS node_edge_mark_pending_fold ON node_edge_mark_pending;
CREATE CONSTRAINT TRIGGER node_edge_mark_pending_fold AFTER INSERT ON node_edge_mark_pending
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hadron_node_edge_mark_fold();
