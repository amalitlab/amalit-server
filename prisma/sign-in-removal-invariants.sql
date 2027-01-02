-- amalit-server#9907 (slice A: support removes a lost sign-in after a notice period): the record of a removal request is
-- append-only and each column belongs to its kind (Prisma can model none of these). Every statement is safe to run again. Each
-- migration carries its own part, copied from here: 20270101120000_sign_in_removal_9907 (the record), 20270102120000_sign_in_
-- removal_checks_9970 (actor and notice gap, behind its HDPRF refusal) and 20270102180000_sign_in_removal_sent_at_9907 (the
-- shape check with REQUESTER_NOT_ADMIN, and the notice's send time).
ALTER TABLE sign_in_removal_events DROP CONSTRAINT IF EXISTS chk_sign_in_removal_event_shape;
ALTER TABLE sign_in_removal_events ADD CONSTRAINT chk_sign_in_removal_event_shape CHECK (
  kind IN ('requested', 'stopped', 'applied', 'dropped')
  AND provider IN ('apple', 'google', 'github', 'passkey')
  AND actor_kind IN ('administrator', 'account', 'system')
  AND (actor_user_id IS NULL) = (actor_kind = 'system')
  AND (kind = 'requested') = (reason IS NOT NULL)
  AND (kind = 'requested') = (effective_at IS NOT NULL)
  AND (kind = 'dropped') = (drop_code IS NOT NULL)
  AND (reason IS NULL OR (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 1000))
  AND (drop_code IS NULL OR drop_code IN ('SIGN_IN_GONE', 'NO_OTHER_WAY_IN', 'ACCOUNT_SUSPENDED', 'ACCOUNT_GONE', 'ACCOUNT_MERGED', 'NOTICE_NOT_DELIVERED', 'REQUESTER_NOT_ADMIN', 'STRONG_SIGN_IN_PRESENT', 'NO_PASSKEYS', 'PASSKEY_USED', 'PASSKEY_REGISTERED', 'TARGET_IS_ADMIN'))
  AND (kind NOT IN ('applied', 'dropped') OR actor_kind = 'system')
  AND (kind <> 'requested' OR actor_kind = 'administrator')
  AND (kind <> 'stopped' OR actor_kind IN ('administrator', 'account'))
  AND (kind = 'applied' AND provider = 'passkey') = (removed_passkey_ids IS NOT NULL)
  AND (removed_passkey_ids IS NULL OR cardinality(removed_passkey_ids) > 0)
);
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
-- One `requested` row and at most one terminal row per request: a double run removes once and records once, and a stop that
-- races the job has one winner.
CREATE UNIQUE INDEX IF NOT EXISTS sign_in_removal_events_one_request_uniq ON sign_in_removal_events (request_id) WHERE kind = 'requested';
CREATE UNIQUE INDEX IF NOT EXISTS sign_in_removal_events_one_terminal_uniq ON sign_in_removal_events (request_id) WHERE kind <> 'requested';
-- At most one open request per account and provider is judged by the door under the account's lock only: no index is a floor
-- for it (a `requested` row with no terminal row cannot be expressed as a partial index).

CREATE OR REPLACE FUNCTION hadron_sign_in_removal_events_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A terminal row belongs to a request: a `requested` row of the same account and provider is there already.
    IF NEW.kind <> 'requested' AND NOT EXISTS (
      SELECT 1 FROM sign_in_removal_events r
      WHERE r.request_id = NEW.request_id AND r.kind = 'requested'
        AND r.account_user_id = NEW.account_user_id AND r.provider = NEW.provider
    ) THEN
      RAISE EXCEPTION 'sign_in_removal_events: a % row needs the request''s requested row for the same account and provider', NEW.kind
        USING ERRCODE = '23514', CONSTRAINT = 'chk_sign_in_removal_event_request';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'sign_in_removal_events is append-only';
END $$;
DROP TRIGGER IF EXISTS sign_in_removal_events_insert_guard ON sign_in_removal_events;
CREATE TRIGGER sign_in_removal_events_insert_guard
  BEFORE INSERT ON sign_in_removal_events
  FOR EACH ROW EXECUTE FUNCTION hadron_sign_in_removal_events_guard();
DROP TRIGGER IF EXISTS sign_in_removal_events_immutable ON sign_in_removal_events;
CREATE TRIGGER sign_in_removal_events_immutable
  BEFORE UPDATE OR DELETE ON sign_in_removal_events
  FOR EACH ROW EXECUTE FUNCTION hadron_sign_in_removal_events_guard();
-- TRUNCATE fires no row trigger; it is the TEST-ONLY cleanup path (src/shared/test/helpers.ts cleanDb), as for the credit ledger.

-- #9907 slice B, BLIND F1: a notice's send time, by the database clock, stamped at its move to SENT and never moved after (a late
-- ack writes SENT again; a hand-set value is ignored). The takes-effect job waits seven days from it. Only a SENT row has one.
ALTER TABLE sign_in_removal_notices DROP CONSTRAINT IF EXISTS chk_sign_in_removal_notice_sent_at;
ALTER TABLE sign_in_removal_notices ADD CONSTRAINT chk_sign_in_removal_notice_sent_at CHECK (sent_at IS NULL OR status = 'SENT');
CREATE OR REPLACE FUNCTION hadron_sign_in_removal_notice_sent_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.status = 'SENT' THEN
    NEW.sent_at := OLD.sent_at;
  ELSIF NEW.status = 'SENT' THEN
    NEW.sent_at := clock_timestamp() AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sign_in_removal_notices_sent_at ON sign_in_removal_notices;
CREATE TRIGGER sign_in_removal_notices_sent_at
  BEFORE UPDATE ON sign_in_removal_notices
  FOR EACH ROW EXECUTE FUNCTION hadron_sign_in_removal_notice_sent_at();
