-- #6835: deleting an edge that is not a comment edge reads neither `nodes` nor `memories`. In hadron_edges_governed_immutable() the
-- DELETE branch tested the kind and the two EXISTS lookups as one condition; for a NULL or INCLUDE kind the planner could still run the
-- lookups first, and a plan cached while `nodes` was small then scanned it once per deleted edge. The kind test now has its own IF.
-- The outcome is the same for every kind (cor:dmo:110:04): a COMMENT_ANCHOR or COMMENT_REPLY edge is refused while its comment node and
-- its memory both exist, and allowed once either is gone; an ordinary or INCLUDE edge is always allowed. The UPDATE branch is unchanged.
--
-- Only this function is replaced (the text below is its definition in prisma/comment-invariants.sql, the one source, plus the
-- `SET search_path = public, pg_temp` of #5096: CREATE OR REPLACE FUNCTION without a SET clause resets the pinned path, and this
-- migration is newer than the loop that pinned it, so it carries its own pin). Triggers, constraints and data are not touched, and the
-- replacement takes no table lock.
-- expand-safe: the previous image runs against this schema (a function replacement with the same outcomes)
-- Governed edges are immutable (cor:dmo:110:01/04). The memory column may
-- follow a cross-memory move of the thread; nothing else changes. A delete is
-- allowed only as part of deleting the comment node (or its whole memory).
CREATE OR REPLACE FUNCTION hadron_edges_governed_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- A kind never changes once set (INCLUDE rows included), and a comment edge
    -- keeps its identity. INCLUDE rows (#2040) are replaced by delete + insert
    -- by the derived-edge sync, never rewritten in place.
    IF OLD.governed_kind = 'INCLUDE' AND NEW.governed_kind IS NOT DISTINCT FROM 'INCLUDE' THEN
      IF OLD.source_id <> NEW.source_id OR OLD.target_id <> NEW.target_id OR OLD.loc <> NEW.loc
         OR OLD.name IS DISTINCT FROM NEW.name OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at THEN
        RAISE EXCEPTION 'COMMENT_INVARIANT: derived include edge % is immutable (replace it by delete and insert)', OLD.id USING ERRCODE = 'check_violation';
      END IF;
    ELSIF OLD.governed_kind IS DISTINCT FROM NEW.governed_kind
       OR (OLD.governed_kind IN ('COMMENT_ANCHOR', 'COMMENT_REPLY') AND (
         OLD.source_id <> NEW.source_id OR OLD.target_id <> NEW.target_id OR OLD.loc <> NEW.loc
         OR OLD.anchor_rev_no IS DISTINCT FROM NEW.anchor_rev_no
         OR OLD.anchor_approval_hash IS DISTINCT FROM NEW.anchor_approval_hash
         OR OLD.name IS DISTINCT FROM NEW.name
         OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)) THEN
      RAISE EXCEPTION 'COMMENT_INVARIANT: governed comment edge % is immutable', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- #6835: the kind is decided from the row alone, in its own IF, so an ordinary or INCLUDE edge (the NULL kind never enters it)
  -- reads neither table. As one condition the planner may order the table lookups ahead of the kind test, and a plan cached while
  -- `nodes` was small then scanned it once per deleted edge.
  IF OLD.governed_kind IN ('COMMENT_ANCHOR', 'COMMENT_REPLY') THEN
    IF EXISTS (SELECT 1 FROM nodes WHERE id = OLD.source_id)
       AND EXISTS (SELECT 1 FROM memories WHERE id = OLD.memory_id) THEN
      RAISE EXCEPTION 'COMMENT_INVARIANT: governed comment edge % is removed only with its comment', OLD.id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN OLD;
END $$;
