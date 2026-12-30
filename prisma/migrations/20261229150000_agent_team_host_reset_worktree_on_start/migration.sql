-- amalit-server#9345 (server half of amalit-cli#4631): a per-host "reset worktree on start" setting.
-- Nullable and additive: null and false both mean OFF, so every existing row stays off with no backfill.
ALTER TABLE "agent_team_hosts" ADD COLUMN "reset_worktree_on_start" BOOLEAN;
