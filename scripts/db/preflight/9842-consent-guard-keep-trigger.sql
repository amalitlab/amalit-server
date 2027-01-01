-- amalit-server#9842: read-only production preflight for migration 20261231140000_user_merge_consent_guard_keep_trigger.
-- Run in a READ ONLY transaction (the runner's read-only session, prod-preflight-receipts mode A). A pre-merge run is under the standing
-- register row for a PR's migration check; any post-deploy run needs its own register row.
-- The migration refuses nothing and reads or writes no rows: this reads the catalog only (booleans and counts), to say which branch its
-- DO block will take on this database. Every value is informational; none blocks the migration.

-- Statement 1: the server, the relation public.user_merge_consents resolves to (qualified, as statement 2 is), and whether the guard function is present yet
-- (false while 20261231060000_user_merge_consent_guard has not reached this database; the same deploy then brings it first).
SELECT current_setting('server_version_num') AS server_version_num,
       to_regclass('public.user_merge_consents')::text AS user_merge_consents_resolves_to,
       to_regprocedure('public.hadron_user_merge_consent_guard()') IS NOT NULL AS guard_function_present;

-- Statement 2: the guard trigger as it stands. guard_triggers is 0 or 1 (the name is unique per table). kept_as_is is 1 when every field
-- the migration compares already matches, so the migration keeps the trigger as it is (the #9842 path); 0 means it puts the trigger in
-- place, as 20261231060000 and 20261231130000 do (expected 0 while those two have not reached this database).
SELECT count(*) AS guard_triggers,
       count(*) FILTER (
         WHERE t.tgfoid = to_regprocedure('public.hadron_user_merge_consent_guard()')
           AND t.tgtype = 23 AND t.tgenabled = 'O' AND t.tgnargs = 0
           AND pg_catalog.cardinality(t.tgattr::int2[]) = 0 AND t.tgqual IS NULL
       ) AS kept_as_is
  FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid = to_regclass('public.user_merge_consents') AND t.tgname = 'user_merge_consents_guard';
