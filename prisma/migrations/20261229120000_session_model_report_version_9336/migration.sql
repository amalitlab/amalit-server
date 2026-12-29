-- #9336: a host reports the model a worker's session runs; the newest report counts.
-- contract: expand-safe, the previous image runs against this schema. One nullable column, no default, nothing rewritten and no
-- constraint added; the previous image never reads or writes it.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_report_version TEXT;
