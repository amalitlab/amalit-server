-- #7057 (cor:agt:050:10, short-lived paragraph) — a session-end request gains the resolution 'withdrawn': a short-lived
-- worker given a task while its request was open is not ended by it. A pure widening of the resolution list in the
-- request-shape CHECK: every row the old CHECK admitted this one admits too, so re-adding the constraint cannot refuse
-- on existing data (this migration refuses nothing). Expand-safe: the previous image writes only the three old values,
-- which still pass. The canonical copy test databases and CI read is prisma/host-operation-invariants.sql; the block
-- below is byte-identical to that file's block.

-- cor:agt:050:10 — a request that a task's assignee end its session is open
-- until resolved once: the session ended, the platform issued worker.end for it
-- (naming that operation), there was no live host, or (#7057) it was withdrawn
-- because the short-lived worker was given a task. Its grace runs forward.
ALTER TABLE task_session_end_requests DROP CONSTRAINT IF EXISTS chk_task_session_end_requests_shape;
ALTER TABLE task_session_end_requests ADD CONSTRAINT chk_task_session_end_requests_shape CHECK (
  due_at >= requested_at AND
  ((resolved_at IS NULL) = (resolution IS NULL)) AND
  (resolution IS NULL OR resolution IN ('ended', 'end-issued', 'no-live-host', 'withdrawn')) AND
  ((resolution IS NOT DISTINCT FROM 'end-issued') = (operation_id IS NOT NULL))
);
