-- hadron-server#8827 (#6382 W1): read-only production preflight for migration 20261226200000_worker_schema_expand_8827.
-- Counts and catalog facts only; no names, no content.
--   workers, apps            : the rows the ALTERs touch (the new columns are nullable or carry a constant default,
--                              so no table rewrite; the apps index build is on this many rows).
--   null_name_workers        : must be 0 (the column is NOT NULL today).
--   workers_without_name_row : workers whose current name has no worker_names row; the migration's backfill inserts
--                              these (ON CONFLICT DO NOTHING). Expected 0.
--   run_by_type, run_by_col, via_import_col, main_agent_col : 0 before the migration (1 means a partial earlier run;
--                              the migration is idempotent either way).
SELECT
  (SELECT count(*) FROM workers)                                                          AS workers,
  (SELECT count(*) FROM apps)                                                             AS apps,
  (SELECT count(*) FROM workers WHERE name IS NULL)                                       AS null_name_workers,
  (SELECT count(*) FROM workers w
     WHERE NOT EXISTS (SELECT 1 FROM worker_names n
                       WHERE n.app_id = w.app_id AND n.worker_id = w.id AND lower(n.name) = lower(w.name))) AS workers_without_name_row,
  (SELECT count(*) FROM pg_type WHERE typname = 'WorkerRunner')                           AS run_by_type,
  (SELECT count(*) FROM information_schema.columns
     WHERE table_name = 'workers' AND column_name = 'run_by')                             AS run_by_col,
  (SELECT count(*) FROM information_schema.columns
     WHERE table_name = 'workers' AND column_name = 'via_import_of_agent_id')             AS via_import_col,
  (SELECT count(*) FROM information_schema.columns
     WHERE table_name = 'apps' AND column_name = 'main_agent_id')                         AS main_agent_col;
