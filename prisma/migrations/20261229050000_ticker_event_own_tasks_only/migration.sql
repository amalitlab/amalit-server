-- #9339: a ticker that names `assignment:matched` may wake only the owner of a task the matcher gave to another worker.
-- contract: expand-safe, the previous image runs against this schema. One additive column with a default (false); nothing is
-- rewritten and no constraint is added. The previous image never reads it, so a ticker with the flag set wakes like one without.
-- ROLLBACK NOTE: on a rollback to the previous image, a flagged ticker wakes its subscribers for EVERY assignment.matched in the App
-- (the flag is ignored), which is wider than they agreed to. Before rolling back, set event_own_tasks_only tickers to enabled = false
-- (UPDATE tickers SET enabled = false WHERE event_own_tasks_only AND enabled RETURNING id), keep the returned ids, and enable only those
-- again after the roll-forward (a ticker that was off before the rollback stays off).
ALTER TABLE tickers ADD COLUMN IF NOT EXISTS event_own_tasks_only BOOLEAN NOT NULL DEFAULT false;
