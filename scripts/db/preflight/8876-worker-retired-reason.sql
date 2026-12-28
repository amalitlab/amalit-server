-- hadron-server#8876 (#6382 W3): read-only production preflight for migration 20261227130000_worker_retired_reason_8876.
-- Counts and catalog facts only; no names, no content.
--   workers                  : the rows the migration scans (the backfill and the CHECK's validation).
--   retired_workers          : the rows the backfill sets to MANUAL (only retireWorker retires today).
--   reason_type, reason_col, stranded_col, reason_check, reason_trigger : 0 before the migration (1 means a partial earlier
--                              run; the migration is idempotent either way).
SELECT
  (SELECT count(*) FROM workers)                                                          AS workers,
  (SELECT count(*) FROM workers WHERE retired_at IS NOT NULL)                             AS retired_workers,
  (SELECT count(*) FROM pg_type WHERE typname = 'WorkerRetiredReason')                    AS reason_type,
  (SELECT count(*) FROM information_schema.columns
     WHERE table_name = 'workers' AND column_name = 'retired_reason')                     AS reason_col,
  (SELECT count(*) FROM information_schema.columns
     WHERE table_name = 'workers' AND column_name = 'stranded_at')                        AS stranded_col,
  (SELECT count(*) FROM pg_constraint WHERE conname = 'chk_workers_retired_reason')       AS reason_check,
  (SELECT count(*) FROM pg_trigger WHERE tgname = 'worker_retired_reason_default')        AS reason_trigger;
