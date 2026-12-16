-- #6366: an alarm for a task whose worker's host lapsed. Additive only: one new table. The previous image runs against this schema.
-- #6366 (Holger QGD A, 2026-12-13) — host-lapsed episodes: a task whose assignee worker cannot be reached because its host's
-- registration lapsed (or the host was removed). One row per (task, host) period; the alarm (`alarm.host-lapsed`) is
-- raised in the same transaction that opens the row, so `event_id` is NOT NULL. One source, shared verbatim with migration
-- 20261216020000_host_lapsed_alarm. Idempotent: every statement is IF NOT EXISTS or drop-then-add.
CREATE TABLE IF NOT EXISTS host_lapsed_episodes (
  id           TEXT PRIMARY KEY,
  app_id       TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE ON UPDATE CASCADE,
  task_id      TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE ON UPDATE CASCADE,
  host_id      TEXT NOT NULL,
  event_id     TEXT NOT NULL REFERENCES agent_team_events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  opened_at    TIMESTAMP(3) NOT NULL,
  ended_at     TIMESTAMP(3),
  ended_reason TEXT
);
-- Unique INDEXES, as Prisma models @unique and `db push` builds them, so push and the migration leave the same catalog.
CREATE UNIQUE INDEX IF NOT EXISTS host_lapsed_episodes_event_id_key ON host_lapsed_episodes (event_id);
CREATE INDEX IF NOT EXISTS host_lapsed_episodes_app_id_ended_at_idx ON host_lapsed_episodes (app_id, ended_at);
CREATE INDEX IF NOT EXISTS host_lapsed_episodes_task_id_idx ON host_lapsed_episodes (task_id);
-- An end is never before its open, and an ended row says why (the closed set of src/modules/team/lib/agentTasks/hostLapsed.ts).
ALTER TABLE host_lapsed_episodes DROP CONSTRAINT IF EXISTS chk_host_lapsed_episodes_shape;
ALTER TABLE host_lapsed_episodes ADD CONSTRAINT chk_host_lapsed_episodes_shape CHECK (
  (ended_at IS NULL AND ended_reason IS NULL)
  OR (ended_at IS NOT NULL AND ended_at >= opened_at
      AND ended_reason IN ('task-ended', 'reassigned', 'session', 'launchable', 'host-returned', 'app-gone'))
);
-- One OPEN episode per (task, host): the race between two passes or instances is decided here.
CREATE UNIQUE INDEX IF NOT EXISTS host_lapsed_episodes_one_open_uniq ON host_lapsed_episodes (task_id, host_id) WHERE ended_at IS NULL;
