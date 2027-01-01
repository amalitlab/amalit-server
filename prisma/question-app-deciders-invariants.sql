-- #9576 (cor:dmo:140:01, QAQA): the App's default question deciders. One source: the function is shared verbatim with migration
-- 20261230170000_app_question_default_deciders_9576 and with the newest migration to carry it,
-- 20261231120000_question_log_move_app_class_9790 (#9790: App-class memories only); questionLogMoveAppClass9790.test.ts pins all three.
-- Idempotent: drop-then-add and CREATE OR REPLACE.
ALTER TABLE "apps" DROP CONSTRAINT IF EXISTS "chk_apps_question_default_deciders";
ALTER TABLE "apps" ADD CONSTRAINT "chk_apps_question_default_deciders"
  CHECK (cardinality("question_default_deciders") <= 20);

CREATE OR REPLACE FUNCTION move_question_default_deciders_to_apps() RETURNS integer
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  moved integer := 0;
  one record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('move_question_default_deciders_to_apps', 9576));

  FOR one IN
    WITH logs AS (
      SELECT m.app_id,
             (SELECT array_agg(d ORDER BY d) FROM jsonb_array_elements_text(n.data -> 'defaultDeciders') AS d) AS deciders
        FROM nodes n
        JOIN memories m ON m.id = n.memory_id
        -- #9790 (SECURITY F1): the App's own tenant only (core/lib/auth/appIdTenant.ts, isAppTenantRow): a memory that names the App
        -- but sits under another organization (or under one where the App is user-owned) is not the App's.
        JOIN apps t ON t.id = m.app_id AND t.organization_id IS NOT DISTINCT FROM m.organization_id
       WHERE n.data ->> 'kind' IN ('question.log', 'decision.log')
         AND n.deleted_at IS NULL
         AND m.app_id IS NOT NULL
         -- #9790: App-class memories only. A personal, private or knowledge memory can carry an app_id, and its log is one
         -- person's or one group's list, never the App's.
         AND m.class = 'app'
    ), per_app AS (
      SELECT app_id, min(deciders) AS deciders, count(DISTINCT deciders) AS kinds
        FROM logs
       WHERE deciders IS NOT NULL
       GROUP BY app_id
    )
    SELECT p.app_id, p.deciders
      FROM per_app p
      JOIN apps a ON a.id = p.app_id
     WHERE p.kinds = 1
       AND cardinality(p.deciders) BETWEEN 1 AND 20
       AND cardinality(coalesce(a.question_default_deciders, ARRAY[]::TEXT[])) = 0
     ORDER BY p.app_id
  LOOP
    UPDATE apps SET question_default_deciders = one.deciders WHERE id = one.app_id;
    INSERT INTO app_question_decider_audits (id, app_id, actor_id, op, before, after, reason)
    VALUES (replace(gen_random_uuid()::text, '-', ''), one.app_id, NULL, 'move',
            ARRAY[]::TEXT[], one.deciders,
            'amalit-server#9576: every question log of the App held this list; it is now the App''s list.');
    moved := moved + 1;
  END LOOP;

  RETURN moved;
END;
$$;
