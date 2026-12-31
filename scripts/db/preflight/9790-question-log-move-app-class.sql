-- amalit-server#9790: read-only production preflight for migration 20261231120000_question_log_move_app_class_9790.
-- Run in a READ ONLY transaction (the runner's read-only session, prod-preflight-receipts mode A). A pre-merge run is under the standing
-- register row for a PR's migration check (Xenophon, team chat #220195); any post-deploy run needs its own grant.
--
-- Statement 1: has this database applied #9576's migration (20261230170000), so that the pre-#9790 move could have run on it?
-- false: nothing was moved and there is nothing to count. The edited 20261230170000 runs the restricted rule when it is applied.
SELECT to_regclass('public.app_question_decider_audits') IS NOT NULL AS migration_9576_applied;

-- Statement 2, only where statement 1 is true: the Apps whose default deciders the move filled (op 'move', no actor) although no
-- App-class question or decision log of the App, under the App's own tenant, holds a list: the list can only have come from logs in
-- non-App-class memories (personal, private, knowledge, group or system) or from another tenant's memory naming the App. Expected 0.
-- It reads the logs as they are now, so it points at Apps to check; it does not prove a wrong move. Above 0: the migration does not
-- undo it (the managers may have kept or changed that list since); the count, with the App ids from the same predicate, goes to the
-- coordinator, who asks each App's managers to confirm or choose their list.
SELECT count(DISTINCT a.app_id) AS apps_moved_from_non_app_class_logs
  FROM app_question_decider_audits a
 WHERE a.op = 'move'
   AND a.actor_id IS NULL
   AND NOT EXISTS (
     SELECT 1
       FROM nodes n
       JOIN memories m ON m.id = n.memory_id
       JOIN apps t ON t.id = m.app_id AND t.organization_id IS NOT DISTINCT FROM m.organization_id
      WHERE m.app_id = a.app_id
        AND m.class = 'app'
        AND n.data ->> 'kind' IN ('question.log', 'decision.log')
        AND n.deleted_at IS NULL
        AND (SELECT array_agg(d) FROM jsonb_array_elements_text(n.data -> 'defaultDeciders') AS d) IS NOT NULL
   );
