-- #8438 (slice A of #6572): `holdOne` (src/modules/team/lib/agentTasks/wakeLimitAlarms.ts) judges
-- `max(ended_at) FROM wake_ceiling_episodes WHERE worker_id = $1 AND ended_at IS NOT NULL` once per worker per pass.
-- The table had `(app_id, ended_at)`, the unique `event_id` and a PARTIAL unique `(worker_id) WHERE ended_at IS NULL`;
-- the partial index cannot serve a closed-episode lookup, so no index covered it. This one does.
--
-- expand-safe: the previous image runs against this schema (an index only; no column, constraint or data change).
--
-- Built CONCURRENTLY, so the hold path's writes to wake_ceiling_episodes are not blocked while it builds. CONCURRENTLY
-- cannot run inside a transaction block, and `prisma migrate deploy` sends a migration file as ONE simple query, which
-- Postgres runs as an implicit transaction only when it holds several statements (SQLSTATE 25001). So this file must
-- stay a single statement: add nothing else here.
--
-- A failed CONCURRENTLY build leaves an INVALID index under this name, which IF NOT EXISTS would then skip. If
-- `\d wake_ceiling_episodes` ever shows it INVALID, drop it and re-run this statement by hand.
-- A failed run also leaves this migration recorded as failed in _prisma_migrations, and `prisma migrate deploy` then refuses
-- to start (P3009). After dropping the INVALID index, run `prisma migrate resolve --rolled-back
-- 20261224200000_wake_ceiling_worker_ended_idx`, then `prisma migrate deploy` builds it again.
-- prisma/wake-alarm-invariants.sql carries the same index for the push + post-push path.
CREATE INDEX CONCURRENTLY IF NOT EXISTS wake_ceiling_episodes_worker_id_ended_at_idx
  ON wake_ceiling_episodes (worker_id, ended_at);
