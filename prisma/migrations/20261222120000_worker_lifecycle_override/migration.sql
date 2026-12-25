-- #6211 (cor:agt:050:10, cor:agt:070:08, "A worker's own lifecycle"): a worker's own lifecycle, null = follow its
-- Agent's. Nullable with no default, so every existing worker keeps exactly the lifecycle it has today.
ALTER TABLE "workers" ADD COLUMN "lifecycle_override" "AgentLifecycle";
