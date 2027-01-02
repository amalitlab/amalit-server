-- amalit-server#9907 slice B, Peter's ruling on BLIND F1 and F2 (PR #10088 comment 8297389225):
-- - the notice's send time (`sent_at`), stamped by the database clock at its move to SENT, so the removal waits seven days from it;
-- - a drop code for a requester who is no longer a live platform administrator at the effective time (REQUESTER_NOT_ADMIN).
-- Expand-safe: a new nullable column, a CHECK the previous image cannot violate (it never writes `sent_at`, and never the new
-- code), and a trigger that stamps the previous image's own moves to SENT too. No backfill: a SENT row from before has no send
-- time, and its request is not due (the ruling).
-- Ordered after 20270102120000_sign_in_removal_checks_9970 (#10087), and independent of it: that migration adds two CHECKs of its
-- own, behind its HDPRF refusal, and this one does not touch them. The statements below are this migration's part of
-- prisma/sign-in-removal-invariants.sql, copied verbatim. The shape check is re-added with one more allowed code, a superset of
-- the one in place, so no existing row can fail it.
ALTER TABLE "sign_in_removal_notices" ADD COLUMN "sent_at" TIMESTAMP(3);

ALTER TABLE sign_in_removal_events DROP CONSTRAINT IF EXISTS chk_sign_in_removal_event_shape;
ALTER TABLE sign_in_removal_events ADD CONSTRAINT chk_sign_in_removal_event_shape CHECK (
  kind IN ('requested', 'stopped', 'applied', 'dropped')
  AND provider IN ('apple', 'google', 'github')
  AND actor_kind IN ('administrator', 'account', 'system')
  AND (actor_user_id IS NULL) = (actor_kind = 'system')
  AND (kind = 'requested') = (reason IS NOT NULL)
  AND (kind = 'requested') = (effective_at IS NOT NULL)
  AND (kind = 'dropped') = (drop_code IS NOT NULL)
  AND (reason IS NULL OR (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 1000))
  AND (drop_code IS NULL OR drop_code IN ('SIGN_IN_GONE', 'NO_OTHER_WAY_IN', 'ACCOUNT_SUSPENDED', 'ACCOUNT_GONE', 'ACCOUNT_MERGED', 'NOTICE_NOT_DELIVERED', 'REQUESTER_NOT_ADMIN'))
  AND (kind NOT IN ('applied', 'dropped') OR actor_kind = 'system')
  AND (kind <> 'requested' OR actor_kind = 'administrator')
  AND (kind <> 'stopped' OR actor_kind IN ('administrator', 'account'))
);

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
