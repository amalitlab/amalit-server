-- #8599 (slice of #7093): the runnable-nodes read, `findNodes` / `appNodes` with `isRunnable: true` at `limit: 20` (the
-- portal's Task Nodes page), walked `nodes_loc_idx` and discarded about 190,000 rows to find 20 (64.6 ms at Braxton's
-- measurement, 0.5 ms with this index). The index holds only the live runnable nodes, by memory and loc (344 kB at that
-- data size). Prisma's schema language can't model a partial index, so post-push.sql carries the same definition.
--
-- expand-safe: the previous image runs against this schema (an index only; no column, constraint or data change, so no
-- migration refusal on existing data).
--
-- Built CONCURRENTLY, so writes to nodes are not blocked while it builds (0.11 s at that size, against 0.05 s for a plain
-- build under a ShareLock). CONCURRENTLY cannot run inside a transaction block, and `prisma migrate deploy` sends a
-- migration file as ONE simple query, which Postgres runs as an implicit transaction only when it holds several
-- statements (SQLSTATE 25001). So this file must stay a single statement: add nothing else here.
--
-- Repeatable: IF NOT EXISTS. A failed CONCURRENTLY build leaves an INVALID index under this name, which IF NOT EXISTS
-- would then skip. If `\d nodes` ever shows it INVALID, drop it and re-run this statement by hand.
CREATE INDEX CONCURRENTLY IF NOT EXISTS nodes_runnable_memory_loc_idx
  ON nodes (memory_id, loc) WHERE is_runnable AND deleted_at IS NULL;
