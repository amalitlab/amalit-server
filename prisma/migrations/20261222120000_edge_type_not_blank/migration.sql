-- #6834 (cor:dmo:060:03): the database refuses a blank edge type. Expand-safe: the previous image's write doors already refuse a
-- blank type, so it never writes one. Both CHECKs are added NOT VALID (a brief lock, no scan of `edges` under it; checked on new
-- writes from then on) and 20261222120100 validates them.
--
-- No explicit BEGIN/COMMIT: Prisma runs the file in one transaction, so SET LOCAL holds for it. A table that stays locked past
-- the timeout (lock_not_available, 55P03) or a deadlock (40P01) is turned into the HDPRF refusal (#3770), so a busy table
-- defers the migration to the next boot instead of stopping boot; nothing is applied then. Idempotent.
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  LOCK TABLE "edges", "pending_edges" IN ACCESS EXCLUSIVE MODE;
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'refusing to add the edge type CHECKs: a table is busy (%)', SQLSTATE
      USING ERRCODE = 'HDPRF',
            HINT = 'The next boot retries (#6834); nothing was applied.';
END $$;

-- #6834 (cor:dmo:060:03): an edge's `type` is never blank at the database either. The write doors already refuse a blank
-- type (readEdgeType trims it with JavaScript's trim()); this adds no rule, it is the backstop for a writer that skips
-- them. `btrim` strips spaces only, so the test is "has at least one non-whitespace character": a tab-only or newline-only
-- value is refused too. One source, shared verbatim with migration 20261222120000_edge_type_not_blank (the CHECKs NOT VALID)
-- and validated by 20261222120100 (pinned by src/composition/test/edgeTypeCheck6834.test.ts). Idempotent: drop-then-add.
ALTER TABLE edges DROP CONSTRAINT IF EXISTS chk_edges_type_not_blank;
ALTER TABLE edges ADD CONSTRAINT chk_edges_type_not_blank CHECK (
  type ~ '[^[:space:]]'
) NOT VALID;
ALTER TABLE pending_edges DROP CONSTRAINT IF EXISTS chk_pending_edges_type_not_blank;
ALTER TABLE pending_edges ADD CONSTRAINT chk_pending_edges_type_not_blank CHECK (
  type ~ '[^[:space:]]'
) NOT VALID;
