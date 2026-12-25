-- #6483: the #6049 edge-set marker follow-ups.
--
-- 1. A marker row outlives its node, so a node hard-deleted and re-created under the same id keeps counting up.
-- 2. A hard delete advances the node's existing marker, so a re-created node never reads the value from before.
-- 3. The marker fold takes the memory totals (#5078) before the markers, so the two COMMIT-time folds cannot deadlock.
--
-- Expand-safe: the previous image runs against this schema. It reads and writes the same columns, and only loses the
-- cascade that removed a hard-deleted node's marker row.

-- DropForeignKey
ALTER TABLE "node_edge_marks" DROP CONSTRAINT IF EXISTS "node_edge_marks_node_id_fkey";

-- #6483: a hard delete takes the node's outgoing edges with it, and its marker row stays. One step for an existing row, so
-- that a node re-created under the same id never reads the value a reader held while the old edges were there. A node with
-- no row never had a marker above 0 and gets none. enable_seqscan is off for the reason on the target functions (#6720).
CREATE OR REPLACE FUNCTION hadron_node_edge_mark_before_source_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp SET enable_seqscan = off AS $$
BEGIN
  INSERT INTO public.node_edge_mark_pending (tx_id, node_id)
  SELECT pg_current_xact_id()::text::bigint, m.node_id FROM public.node_edge_marks m WHERE m.node_id = OLD.id
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS node_edge_mark_source_delete ON nodes;
CREATE TRIGGER node_edge_mark_source_delete BEFORE DELETE ON nodes
  FOR EACH ROW EXECUTE FUNCTION hadron_node_edge_mark_before_source_delete();

-- The fold is shared verbatim with prisma/node-edge-mark-invariants.sql (pinned by edgeMarkPlan6720.test.ts).
CREATE OR REPLACE FUNCTION hadron_node_edge_mark_fold() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE d record;
BEGIN
  -- One event per pending row; the first one folds them all, the rest find their row gone.
  PERFORM 1 FROM public.node_edge_mark_pending WHERE tx_id = NEW.tx_id AND node_id = NEW.node_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- #6483: one lock order for the two COMMIT-time folds, memory totals (#5078) before markers, whichever fires first.
  -- Take every total this transaction will change, in memory order, before the first marker. A memory with no total row yet
  -- gets one at zero, so that there is a row to lock; its fold adds the change. A total already folded is already locked.
  INSERT INTO public.memory_node_totals (memory_id, live_nodes)
  SELECT m.id, 0 FROM public.memories m
  WHERE m.id IN (SELECT p.memory_id FROM public.memory_node_pending p WHERE p.tx_id = NEW.tx_id
                 GROUP BY p.memory_id HAVING sum(p.delta) <> 0)
  ORDER BY m.id
  ON CONFLICT (memory_id) DO UPDATE SET live_nodes = memory_node_totals.live_nodes;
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
