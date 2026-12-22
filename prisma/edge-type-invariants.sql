-- #6834 (cor:dmo:060:03): an edge's `type` is never blank at the database either. The write doors already refuse a blank
-- type (readEdgeType trims it with JavaScript's trim()); this adds no rule, it is the backstop for a writer that skips
-- them. `btrim` strips spaces only, so the test is "has at least one non-whitespace character": a tab-only or newline-only
-- value is refused too. One source, shared verbatim with migration 20261222120000_edge_type_not_blank (the CHECKs NOT VALID)
-- and validated by 20261222120100 (pinned by src/composition/test/edgeTypeCheck6834.test.ts). Idempotent: drop-then-add.
ALTER TABLE edges DROP CONSTRAINT IF EXISTS chk_edges_type_not_blank;
ALTER TABLE edges ADD CONSTRAINT chk_edges_type_not_blank CHECK (
  type ~ '[^[:space:]]'
);
ALTER TABLE pending_edges DROP CONSTRAINT IF EXISTS chk_pending_edges_type_not_blank;
ALTER TABLE pending_edges ADD CONSTRAINT chk_pending_edges_type_not_blank CHECK (
  type ~ '[^[:space:]]'
);
