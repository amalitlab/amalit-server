-- amalit-server#8877 (#6382 W4): read-only production preflight for scripts/db/backfill-install-workers-8877.ts.
-- The same counts as the script's dry run, one row, counts only (no id, name or content); the test
-- scripts/db/backfill-install-workers-8877.test.ts pins that this file and the dry run agree on a fixture of every case.
--   pairs               : pairs judged (every row install, and every pair with a non-retired unstranded Worker, in Apps
--                         not deleted; an uninstalled App is in scope, its reinstall makes its pairs read installed again)
--   make                : (a) row installs that get a default Worker
--   revive              : (a) UNINSTALL Workers of row installs that the reconcile revives
--   remark              : non-retired Workers of row installs whose import marker or stranded mark is rewritten
--   strand ... strand_host, strand_live_grants : (b) Workers stranded (QAGM = b receipt), and the live grants they hold (kept)
--   derived_skipped     : pairs with no row and an import edge into the App (W5, #8878)
--   deleted_app_skipped : pairs in a deleted App that a live App would have judged (a row, or a non-retired unstranded Worker)
-- Witnesses as the backfill judges them: a row whose Agent is live; else an import edge to the live Agent from a live Agent
-- with a row in the App, one hop and licence-free (loadUnfilteredAppInstallationPage: no recursive fold), whatever the App's
-- or organization's state. Run it read-only (the standing preflight row: default_transaction_read_only=on).
WITH live_app AS (
  SELECT a.id FROM apps a WHERE a.deleted_at IS NULL
), pairs AS (
  SELECT aa.app_id, aa.agent_id FROM app_agents aa JOIN live_app la ON la.id = aa.app_id
  UNION
  SELECT w.app_id, w.agent_id FROM workers w JOIN live_app la ON la.id = w.app_id
    WHERE w.retired_at IS NULL AND w.stranded_at IS NULL
), judged AS (
  SELECT p.app_id, p.agent_id,
    EXISTS (SELECT 1 FROM app_agents aa JOIN agents ag ON ag.id = aa.agent_id AND ag.deleted_at IS NULL
      WHERE aa.app_id = p.app_id AND aa.agent_id = p.agent_id) AS row_witness,
    EXISTS (SELECT 1 FROM app_agents aa JOIN agents pa ON pa.id = aa.agent_id AND pa.deleted_at IS NULL
      JOIN agent_imports ai ON ai.parent_agent_id = aa.agent_id AND ai.imported_agent_id = p.agent_id
      JOIN agents ia ON ia.id = ai.imported_agent_id AND ia.deleted_at IS NULL
      WHERE aa.app_id = p.app_id) AS import_witness
  FROM pairs p
), strand AS (
  SELECT w.* FROM judged j JOIN workers w ON w.app_id = j.app_id AND w.agent_id = j.agent_id
    WHERE NOT j.row_witness AND NOT j.import_witness AND w.retired_at IS NULL AND w.stranded_at IS NULL
), row_pair AS (
  SELECT j.app_id, j.agent_id,
    (SELECT count(*) FROM workers w WHERE w.app_id = j.app_id AND w.agent_id = j.agent_id AND w.retired_at IS NULL) AS live,
    (SELECT count(*) FROM workers w WHERE w.app_id = j.app_id AND w.agent_id = j.agent_id
       AND w.retired_at IS NOT NULL AND w.retired_reason = 'UNINSTALL') AS uninstalled,
    (SELECT count(*) FROM workers w WHERE w.app_id = j.app_id AND w.agent_id = j.agent_id AND w.retired_at IS NULL
       AND (w.via_import_of_agent_id IS NOT NULL OR w.stranded_at IS NOT NULL)) AS stale
  FROM judged j WHERE j.row_witness
)
SELECT
  (SELECT count(*) FROM judged)                                                              AS pairs,
  (SELECT count(*) FROM row_pair WHERE live + uninstalled = 0)                               AS make,
  (SELECT coalesce(sum(uninstalled), 0) FROM row_pair)                                       AS revive,
  (SELECT coalesce(sum(stale), 0) FROM row_pair)                                             AS remark,
  (SELECT count(*) FROM strand)                                                              AS strand,
  (SELECT count(*) FROM strand WHERE name IS NOT NULL)                                       AS strand_named,
  (SELECT count(*) FROM strand WHERE held_by_user_id IS NOT NULL)                            AS strand_held,
  (SELECT count(*) FROM strand WHERE run_by = 'HOST')                                        AS strand_host,
  (SELECT count(*) FROM grants g JOIN strand s ON s.id = g.worker_id
     WHERE g.activated_at IS NOT NULL AND g.revoked_at IS NULL AND g.holder_departed_at IS NULL AND g.secret_deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM apps ga WHERE ga.id = g.app_id AND ga.deleted_at IS NOT NULL)
       AND (g.starts_at IS NULL OR g.starts_at <= (clock_timestamp() AT TIME ZONE 'UTC'))
       AND (g.expires_at IS NULL OR g.expires_at > (clock_timestamp() AT TIME ZONE 'UTC'))
       AND (g.max_uses IS NULL OR g.use_count < g.max_uses)
       AND NOT EXISTS (SELECT 1 FROM actions x WHERE x.name = g.action
         AND ((x.max_uses IS NOT NULL AND g.use_count >= x.max_uses)
           OR (x.lifetime_seconds IS NOT NULL
               AND g.activated_at + make_interval(secs => x.lifetime_seconds) <= (clock_timestamp() AT TIME ZONE 'UTC'))))) AS strand_live_grants,
  (SELECT count(*) FROM judged WHERE NOT row_witness AND import_witness)                     AS derived_skipped,
  (SELECT count(*) FROM (
     SELECT aa.app_id, aa.agent_id FROM app_agents aa JOIN apps a ON a.id = aa.app_id WHERE a.deleted_at IS NOT NULL
     UNION
     SELECT w.app_id, w.agent_id FROM workers w JOIN apps a ON a.id = w.app_id
       WHERE a.deleted_at IS NOT NULL AND w.retired_at IS NULL AND w.stranded_at IS NULL) dp) AS deleted_app_skipped;
