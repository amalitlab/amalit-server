-- #8536 (hrn:node:hadronmemory.com:specs:cor:acl:140:03; follow-up of #8528 / PR #8553, which ships the column, the guard and the delete door):
-- CONTRACT migration 2. End every grant that names a secret that no longer exists, by the rule #8528's delete door applies at delete time:
-- stamp `grants.secret_deleted_at`, so the grant reads SECRET_DELETED. DATA ONLY: no column, no function, no trigger.
-- expand-safe / contract: the previous image runs against the result (it reads the column as unknown and never writes it; the #8528 guard
-- skips an old-image revoke or departure aimed at a stamped row). It stamps rows the guard admits (a PAST stamp on a row whose expiry has
-- since passed is admitted: the guard checks the other end stamps and "not in the future", never the expiry), so it needs no trigger bypass.
--
-- Scope, a grant that is ALL of:
--   * `action` is secret.reveal or secret.use (the one READ_CLIENT_GRANT_ACTIONS list);
--   * `action_values->>'secret'` names no row in `secrets` (a grant of a soft-deleted App is included: its grants allow nothing while the
--     App is deleted, but the record should still say why they ended);
--   * it has no `revoked_at`, `holder_departed_at` or `secret_deleted_at` (a first end stands, ruling 0259; a second run stamps nothing).
--
-- The time a grant is dated from, the first that exists:
--   1. the secret's own DELETE event in `secret_events` (owner = the grant's App);
--   2. else the grant's read client with end_reason = 'SECRET_DELETED': its `ended_at` (the `secrets` BEFORE DELETE trigger writes it on
--      any delete, even one that skipped the event);
--   3. else THIS MIGRATION'S OWN TIME. LIMIT (the #4179 condition): case 3 does not know when the secret went. A missing `secrets` row
--      means it went AFTER the grant was created (create.ts refuses a grant whose secret does not exist in that App), so the stamp is a
--      valid end, only a late one. A row inserted by hand around that door would be stamped too; the production preflight count (by dating
--      case) is where that is caught. Case 3 is expected empty or nearly: every delete door writes the event, kept for the App's life.
-- A stamp never precedes its grant: the stamped time is the LATER of the dating time and the grant's `created_at` (a grant created just
-- after the event, by the then-unlocked secret.reveal ask #8528 fixed).
--
-- "Already ended" is judged at the DELETION's time D, not the migration's. A grant that expired or was spent AFTER D had not ended by D:
-- stamp it, at D. A grant that expired or was spent AT OR BEFORE D keeps that end (no stamp). Expiry: `expires_at <= D` (a pending grant
-- past its expiry reads EXPIRED too), or the action's lifetime from activation. Spent: the use count reached the grant's or the action's
-- limit; WHEN is the time of the limit-th OK read or use event of its read client (secret_events, kind REVEAL or USE, ordered at, seq).
-- A spent grant whose limit-th event cannot be found keeps its end: it already allows nothing, and no date is invented.
--
-- Refusal: a stamp time later than this migration's own time (an event or client dated in the future) would be refused by the guard and
-- crash-loop the boot, so it raises SQLSTATE HDPRF instead (boot marks it rolled back and serves; #3770). Idempotent: re-running stamps
-- nothing. The production preflight (read-only: the count of grants in scope, by App and by dating case 1, 2, 3, and how many expired
-- after the deletion) is a separate step with its own register row, linked from the pull request.
DO $backfill$
DECLARE
  -- TRUNCATED to the millisecond, never rounded up: the guard's own db_now (clock_timestamp(), read later, in the trigger) must not be
  -- earlier than a stamp taken here (#8528: a stamp later than db_now is refused).
  mig_now timestamp(3) := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3);
  future_n integer;
  n1 integer; n2 integer; n3 integer; n_all integer;
BEGIN
  DROP TABLE IF EXISTS _secret_gone_grants;
  CREATE TEMP TABLE _secret_gone_grants ON COMMIT DROP AS
  WITH scope AS (
    SELECT g.id, g.created_at, g.expires_at, g.activated_at, g.use_count, g.max_uses, g.action,
           g.action_values->>'secret' AS secret_id, g.app_id
      FROM grants g
     WHERE g.action IN ('secret.reveal', 'secret.use')
       AND g.action_values->>'secret' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM secrets s WHERE s.id = g.action_values->>'secret')
       AND EXISTS (SELECT 1 FROM apps a WHERE a.id = g.app_id)
       AND g.revoked_at IS NULL AND g.holder_departed_at IS NULL AND g.secret_deleted_at IS NULL
  ), dated AS (
    SELECT sc.*,
           (SELECT min(e.at) FROM secret_events e WHERE e.owner_type = 'app' AND e.owner_id = sc.app_id
               AND e.secret_id = sc.secret_id AND e.kind = 'DELETE')::timestamp(3) AS ev_at,
           (SELECT min(c.ended_at) FROM secret_read_clients c WHERE c.grant_id = sc.id AND c.end_reason = 'SECRET_DELETED')::timestamp(3) AS client_at,
           (SELECT min(c.id) FROM secret_read_clients c WHERE c.grant_id = sc.id) AS client_id, -- one client per grant (grant_id is UNIQUE); min() keeps it total
           x.max_uses AS action_max_uses, x.lifetime_seconds
      FROM scope sc LEFT JOIN actions x ON x.name = sc.action
  ), withd AS (
    SELECT d.*, COALESCE(d.ev_at, d.client_at, mig_now) AS dd,
           CASE WHEN d.ev_at IS NOT NULL THEN 1 WHEN d.client_at IS NOT NULL THEN 2 ELSE 3 END AS dating_case,
           CASE WHEN d.max_uses IS NULL THEN d.action_max_uses WHEN d.action_max_uses IS NULL THEN d.max_uses
                ELSE LEAST(d.max_uses, d.action_max_uses) END AS use_limit
      FROM dated d
  ), spent AS (
    SELECT w.*, CASE WHEN w.use_limit IS NOT NULL AND w.use_limit >= 1 AND w.use_count >= w.use_limit AND w.client_id IS NOT NULL THEN
             (SELECT e.at FROM secret_events e WHERE e.client_id = w.client_id AND e.kind IN ('REVEAL', 'USE') AND e.outcome = 'OK'
               ORDER BY e.at, e.seq OFFSET (w.use_limit - 1) LIMIT 1)::timestamp(3) END AS spent_at,
           (w.use_limit IS NOT NULL AND COALESCE(w.use_count, 0) >= w.use_limit) AS is_spent
      FROM withd w
  )
  SELECT id, dating_case, GREATEST(dd, created_at) AS stamp_at
    FROM spent
   WHERE NOT (expires_at IS NOT NULL AND expires_at <= dd)
     AND NOT (activated_at IS NOT NULL AND lifetime_seconds IS NOT NULL AND activated_at + make_interval(secs => lifetime_seconds) <= dd)
     AND NOT (activated_at IS NOT NULL AND is_spent AND (spent_at IS NULL OR spent_at <= dd));

  SELECT count(*) INTO future_n FROM _secret_gone_grants WHERE stamp_at > mig_now;
  IF future_n > 0 THEN
    RAISE EXCEPTION '#8536: % grant(s) name a secret deleted at a time later than this migration (a future-dated event or client end); not stamped', future_n
      USING ERRCODE = 'HDPRF';
  END IF;

  SELECT count(*), count(*) FILTER (WHERE dating_case = 1), count(*) FILTER (WHERE dating_case = 2), count(*) FILTER (WHERE dating_case = 3)
    INTO n_all, n1, n2, n3 FROM _secret_gone_grants;
  -- The migration's own record (the stamps carry no marker of their own): how many grants it ended, by dating case.
  RAISE NOTICE '#8536: ending % grant(s) of deleted secrets (dated from the DELETE event: %, from the ended read client: %, from this migration: %)', n_all, n1, n2, n3;

  UPDATE grants g SET secret_deleted_at = t.stamp_at, updated_at = mig_now
    FROM _secret_gone_grants t
   WHERE g.id = t.id AND g.revoked_at IS NULL AND g.holder_departed_at IS NULL AND g.secret_deleted_at IS NULL;
END
$backfill$;
