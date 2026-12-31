-- amalit-server#9790 (split from #9678 item 6; cor:dmo:140:01): the move of a question log's default deciders up to its App reads
-- App-class memories only. #9576's function (migration 20261230170000) read every memory with an app_id, so a log in an App-scoped
-- personal, private or knowledge memory (one person's or one group's own list) could become the whole App's list.
--
-- 1. The function is replaced by the restricted one, the same text as prisma/question-app-deciders-invariants.sql (one source; the
--    newest migration to carry it). Migration 20261230170000 carries the same text, edited in place for every database that has not
--    applied it yet, so on those its own call already runs the restricted rule (the PR names which databases had applied it).
-- 2. It is called again. On a database that applied 20261230170000 before this edit, an App that a differing personal log kept from
--    moving now gets its App-class logs' list, as a fresh database does. It only fills an App whose list is still empty, so it never
--    overwrites a list that was moved or chosen, and a second run changes nothing.
--
-- No HDPRF refusal: there is nothing a refusal could protect. A list already moved from non-App-class logs is not undone here (it may
-- have been confirmed or edited since, and the managers own it); the read-only preflight in the PR counts such Apps. Refusing would
-- only keep the wider function in place.
--
-- Expand-safe: no table, column or constraint changes; no server version calls this function (only migrations do).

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

SELECT move_question_default_deciders_to_apps();
