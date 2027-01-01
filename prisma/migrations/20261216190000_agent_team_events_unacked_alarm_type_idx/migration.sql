-- #6855: pendingTaskWakes reads the unacknowledged wake-budget alarms and the unacknowledged task-less alarms by event
-- type. agent_team_events_unacked_alarms_idx holds the same alarms but by id, so each of the two reads went through every
-- unacknowledged alarm, once per App and stall tick. This index answers both from the alarms of the asked types.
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
CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_team_events_unacked_alarm_type_idx
  ON agent_team_events (type) WHERE severity = 'alarm' AND acknowledged_at IS NULL;
