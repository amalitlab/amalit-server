-- amalit-server#9970 slice 3: two CHECKs on sign_in_removal_events (who wrote the row; the notice gap of a requested row).
--
-- expand-safe: no column, table or index changes. The table exists since 20270101120000_sign_in_removal_9907 and the previous image
-- writes it, so each check is one that image never violates: its `requested` row reads the clock twice in one statement (a gap
-- of microseconds, inside the one second the check allows), its administrator never requests their own account, and its stop
-- row is `account` exactly when the caller is the account. The tighter form (equality) is for a release after this one.
--
-- A row that already breaks a check refuses the migration with SQLSTATE HDPRF (boot marks it rolled back and serves, #3770).
-- The read-only preflight that says whether any row does is the deploy owners', under a register row; it is not run from here:
--   SELECT count(*) FROM sign_in_removal_events WHERE
--     (kind = 'requested' AND (actor_user_id = account_user_id OR NOT ((effective_at - occurred_at) BETWEEN interval '7 days' - interval '1 second' AND interval '7 days')))
--     OR (kind = 'stopped' AND (actor_kind = 'account') <> (actor_user_id = account_user_id));
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM sign_in_removal_events WHERE
      (kind = 'requested' AND (actor_user_id = account_user_id OR NOT ((effective_at - occurred_at) BETWEEN interval '7 days' - interval '1 second' AND interval '7 days')))
      OR (kind = 'stopped' AND (actor_kind = 'account') <> (actor_user_id = account_user_id))
  ) THEN
    RAISE EXCEPTION 'sign_in_removal_events holds a row that breaks chk_sign_in_removal_event_actor or chk_sign_in_removal_event_notice_gap' USING ERRCODE = 'HDPRF';
  END IF;
END $$;

-- amalit-server#9970 slice 3: who wrote the row, and how long the notice runs. Two checks of their own, each added beside the
-- shape check so a release that cannot yet write a violating row can carry them.
-- Actor: an administrator's `requested` row is never about the administrator's own account (the door refuses it); a `stopped`
-- row is `account` exactly when the actor is the account itself, and `administrator` when it is someone else.
ALTER TABLE sign_in_removal_events DROP CONSTRAINT IF EXISTS chk_sign_in_removal_event_actor;
ALTER TABLE sign_in_removal_events ADD CONSTRAINT chk_sign_in_removal_event_actor CHECK (
  (kind <> 'requested' OR actor_user_id <> account_user_id)
  AND (kind <> 'stopped' OR (actor_kind = 'account') = (actor_user_id = account_user_id))
);
-- Notice gap: a `requested` row takes effect seven days after it was written, both dates from ONE timestamp (the door writes
-- them so). The floor is the notice period, never shorter by more than one second; the ceiling is seven days. The second of
-- slack is there for the previous release, which read the clock twice in one statement (microseconds apart), and is for a later
-- release to close to equality.
ALTER TABLE sign_in_removal_events DROP CONSTRAINT IF EXISTS chk_sign_in_removal_event_notice_gap;
ALTER TABLE sign_in_removal_events ADD CONSTRAINT chk_sign_in_removal_event_notice_gap CHECK (
  kind <> 'requested'
  OR (effective_at - occurred_at) BETWEEN interval '7 days' - interval '1 second' AND interval '7 days'
);
