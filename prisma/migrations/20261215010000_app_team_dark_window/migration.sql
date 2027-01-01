-- #4531 (cor:agt:050:34, QCB = B) — each App's own dark-team window: 10 minutes to 24 hours, default 30 minutes.
-- Expand-safe: a NOT NULL column with a default, so the previous image's inserts and reads are unaffected.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "team_dark_window_seconds" INTEGER NOT NULL DEFAULT 1800;
ALTER TABLE apps DROP CONSTRAINT IF EXISTS chk_apps_team_dark_window;
ALTER TABLE apps ADD CONSTRAINT chk_apps_team_dark_window CHECK (team_dark_window_seconds BETWEEN 600 AND 86400);
