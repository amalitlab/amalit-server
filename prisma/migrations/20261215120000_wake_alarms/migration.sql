-- #5900: the wake-ceiling alarm and the daily-budget alarm. Additive only: one new table, one new App column with a
-- default and one new nullable column on app_wake_days. The previous image runs against this schema.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS wake_ceiling_alarm_seconds INTEGER NOT NULL DEFAULT 3600;
ALTER TABLE app_wake_days ADD COLUMN IF NOT EXISTS alarm_raised_at TIMESTAMP(3);
-- #5900 (hrn:node:hadronmemory.com:specs:cor:agt:080:13, :15) — the wake-ceiling and daily-budget alarms: the App's
-- sustained-hold window, the budget alarm's day claim and the ceiling episodes. One source, shared verbatim with migration
-- 20261215120000_wake_alarms. Idempotent: every statement is IF NOT EXISTS or drop-then-add.
ALTER TABLE apps DROP CONSTRAINT IF EXISTS chk_apps_wake_ceiling_alarm_seconds;
ALTER TABLE apps ADD CONSTRAINT chk_apps_wake_ceiling_alarm_seconds CHECK (
  wake_ceiling_alarm_seconds BETWEEN 600 AND 86400
);

CREATE TABLE IF NOT EXISTS wake_ceiling_episodes (
  id           TEXT PRIMARY KEY,
  app_id       TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE ON UPDATE CASCADE,
  worker_id    TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE ON UPDATE CASCADE,
  held_since   TIMESTAMP(3) NOT NULL,
  last_held_at TIMESTAMP(3) NOT NULL,
  alarmed_at   TIMESTAMP(3),
  event_id     TEXT REFERENCES agent_team_events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  ended_at     TIMESTAMP(3)
);
CREATE UNIQUE INDEX IF NOT EXISTS wake_ceiling_episodes_event_id_key ON wake_ceiling_episodes (event_id);
CREATE INDEX IF NOT EXISTS wake_ceiling_episodes_app_id_ended_at_idx ON wake_ceiling_episodes (app_id, ended_at);
ALTER TABLE wake_ceiling_episodes DROP CONSTRAINT IF EXISTS chk_wake_ceiling_episodes_shape;
ALTER TABLE wake_ceiling_episodes ADD CONSTRAINT chk_wake_ceiling_episodes_shape CHECK (
  last_held_at >= held_since
  AND (ended_at IS NULL OR ended_at >= last_held_at)
  AND ((alarmed_at IS NULL) = (event_id IS NULL))
);
-- One OPEN episode per worker: the race between two passes or instances is decided here.
CREATE UNIQUE INDEX IF NOT EXISTS wake_ceiling_episodes_one_open_uniq ON wake_ceiling_episodes (worker_id) WHERE ended_at IS NULL;

-- #1162: the episode's worker column is a typed Worker reference, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "wake_ceiling_episodes";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "wake_ceiling_episodes"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');
