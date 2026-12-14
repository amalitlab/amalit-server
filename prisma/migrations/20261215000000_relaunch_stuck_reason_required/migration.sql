-- #5870 (BLIND F2 on #5826): chk_relaunch_stuck_episodes_shape refuses a RELAUNCH_REFUSED or RELAUNCH_FAILED episode
-- whose repair_reason is NULL. contract: it refuses a shape no writer stores (the door refuses the report with
-- REPAIR_REASON_INVALID since #5826, deployed in 0.89.0); a row of it, if any, makes this migration refuse with HDPRF.
-- Nothing else changes: the statements below re-apply the table, indexes and fence idempotently.

-- prisma/relaunch-stuck-invariants.sql, verbatim.
-- #5704 (Holger QAI, answer A) — relaunch-stuck episodes: a host reports it cannot bring a worker back. At most ONE open
-- episode per worker; the alarm is raised later by the stall pass, so `event_id` is NULL until then and unique after.
CREATE TABLE IF NOT EXISTS relaunch_stuck_episodes (
  id            TEXT PRIMARY KEY,
  app_id        TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE ON UPDATE CASCADE,
  worker_id     TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE ON UPDATE CASCADE,
  event_id      TEXT REFERENCES agent_team_events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  repair        TEXT NOT NULL,
  repair_reason TEXT,
  opened_at     TIMESTAMP(3) NOT NULL,
  ended_at      TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS relaunch_stuck_episodes_app_id_ended_at_idx ON relaunch_stuck_episodes (app_id, ended_at);
-- A unique INDEX, not a UNIQUE constraint: the shape (and name) Prisma's @unique gives under push, so replay and push agree.
CREATE UNIQUE INDEX IF NOT EXISTS relaunch_stuck_episodes_event_id_key ON relaunch_stuck_episodes (event_id);
-- The closed codes of src/modules/team/lib/workerTerminal.ts: a refusal or failure carries a reason of its own set, the
-- other two none. #5870: `repair_reason IS NOT NULL` on the first two arms, since `IN (...)` is NULL for a NULL reason and
-- a CHECK passes on NULL. The door refuses that report already (REPAIR_REASON_INVALID), so no writer stores the shape;
-- should a row of it exist, refuse with HDPRF (CLAUDE.md, #3770) before the ADD CONSTRAINT would fail with a raw 23514,
-- under the lock the ALTER takes, so no such row can be written between the count and the constraint.
DO $$
DECLARE n bigint;
BEGIN
  LOCK TABLE relaunch_stuck_episodes IN ACCESS EXCLUSIVE MODE;
  SELECT count(*) INTO n FROM relaunch_stuck_episodes
    WHERE repair IN ('RELAUNCH_REFUSED', 'RELAUNCH_FAILED') AND repair_reason IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION '#5870: % relaunch_stuck_episodes row(s) are RELAUNCH_REFUSED or RELAUNCH_FAILED with no repair_reason; the tightened chk_relaunch_stuck_episodes_shape refuses them. Give each its reason or delete it, then rerun.', n
      USING ERRCODE = 'HDPRF';
  END IF;
END $$;
ALTER TABLE relaunch_stuck_episodes DROP CONSTRAINT IF EXISTS chk_relaunch_stuck_episodes_shape;
ALTER TABLE relaunch_stuck_episodes ADD CONSTRAINT chk_relaunch_stuck_episodes_shape CHECK (
  (ended_at IS NULL OR ended_at >= opened_at) AND (
    (repair = 'RELAUNCH_REFUSED' AND repair_reason IN ('IDENTITY_MISMATCH', 'DUPLICATE_AGENT', 'NO_LAUNCHER_PROFILE') AND repair_reason IS NOT NULL)
    OR (repair = 'RELAUNCH_FAILED' AND repair_reason IN ('LAUNCH_EXIT_NONZERO', 'TERMINAL_CREATE_REFUSED', 'TIMEOUT', 'SETUP_FAILED', 'VERIFY_FAILED') AND repair_reason IS NOT NULL)
    OR (repair IN ('CAP_REACHED', 'NO_SNAPSHOT') AND repair_reason IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS relaunch_stuck_episodes_one_open_uniq ON relaunch_stuck_episodes (worker_id) WHERE ended_at IS NULL;

-- #1162: the episode's worker column is a typed Worker reference, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "relaunch_stuck_episodes";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "relaunch_stuck_episodes"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');
