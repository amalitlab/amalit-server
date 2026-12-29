-- #9339: a ticker that names `assignment:matched` may wake only the owner of a task the matcher gave to another worker.
-- contract: expand-safe, the previous image runs against this schema. One additive column with a default (false); nothing is
-- rewritten and no constraint is added. The previous image never reads it, so a ticker with the flag set wakes like one without.
ALTER TABLE tickers ADD COLUMN IF NOT EXISTS event_own_tasks_only BOOLEAN NOT NULL DEFAULT false;
