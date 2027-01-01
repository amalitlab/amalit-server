-- #7161: the lead-cadence clock reads each lead's newest counted assignment (`task.assigned` / `task.reassigned` by
-- that worker) once per App and once more per lead on every stall pass. No index served it, so each read was a
-- sequential scan of the whole table. This index holds only the counted events, by actor, App and time, so each lead is
-- answered from the top of its entries.
--
-- expand-safe: the previous image runs against this schema (an index only; no column, constraint or data change).
--
-- Built CONCURRENTLY, so writes to agent_team_events are not blocked while it builds. CONCURRENTLY cannot run inside a
-- transaction block, and `prisma migrate deploy` sends a migration file as ONE simple query, which Postgres runs as an
-- implicit transaction only when it holds several statements (SQLSTATE 25001). So this file must stay a single
-- statement: add nothing else here.
--
-- A failed CONCURRENTLY build leaves an INVALID index under this name, which IF NOT EXISTS would then skip. If
-- `\d agent_team_events` ever shows it INVALID, drop it and re-run this statement by hand.
CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_team_events_counted_assignment_idx
  ON agent_team_events (actor_worker_id, app_id, created_at) WHERE type IN ('task.assigned', 'task.reassigned');
