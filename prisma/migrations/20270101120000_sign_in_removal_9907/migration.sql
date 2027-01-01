-- amalit-server#9907 (slice A): support remove a lost provider sign-in after a notice period. This slice adds the record of
-- a request (append-only), the pending notice to the account's person, and nothing that removes a sign-in: the job that takes
-- effect is slice B.
--
-- expand-safe: two new tables the previous image never reads or writes; no existing table changes and no data is rewritten,
-- so nothing refuses on data and no preflight is owed.
CREATE TABLE "sign_in_removal_events" (
    "id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "account_user_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "actor_kind" TEXT NOT NULL,
    "reason" TEXT,
    "effective_at" TIMESTAMP(3),
    "drop_code" TEXT,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sign_in_removal_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "sign_in_removal_events_request_id_idx" ON "sign_in_removal_events"("request_id");
CREATE INDEX "sign_in_removal_events_account_user_id_provider_idx" ON "sign_in_removal_events"("account_user_id", "provider");
CREATE INDEX "sign_in_removal_events_kind_effective_at_idx" ON "sign_in_removal_events"("kind", "effective_at");

CREATE TABLE "sign_in_removal_notices" (
    "request_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "effective_at" TIMESTAMP(3) NOT NULL,
    "status" "UserDeletionNoticeStatus" NOT NULL DEFAULT 'PENDING',
    "recipient_ciphertext" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_until" TIMESTAMP(3),
    "claim_token" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sign_in_removal_notices_pkey" PRIMARY KEY ("request_id")
);
CREATE INDEX "sign_in_removal_notices_status_idx" ON "sign_in_removal_notices"("status");

-- The checks, the unique indexes and the append-only triggers: prisma/sign-in-removal-invariants.sql, verbatim.
-- amalit-server#9907 (slice A: support removes a lost sign-in after a notice period): the record of a removal request is
-- append-only and each column belongs to its kind (Prisma can model none of these). One source, shared verbatim with migration
-- 20270101120000_sign_in_removal_9907.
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
  AND (drop_code IS NULL OR drop_code IN ('SIGN_IN_GONE', 'NO_OTHER_WAY_IN', 'ACCOUNT_SUSPENDED', 'ACCOUNT_GONE', 'ACCOUNT_MERGED', 'NOTICE_NOT_DELIVERED'))
  AND (kind NOT IN ('applied', 'dropped') OR actor_kind = 'system')
  AND (kind <> 'requested' OR actor_kind = 'administrator')
  AND (kind <> 'stopped' OR actor_kind IN ('administrator', 'account'))
);
-- One `requested` row and at most one terminal row per request: a double run removes once and records once, and a stop that
-- races the job has one winner.
CREATE UNIQUE INDEX IF NOT EXISTS sign_in_removal_events_one_request_uniq ON sign_in_removal_events (request_id) WHERE kind = 'requested';
CREATE UNIQUE INDEX IF NOT EXISTS sign_in_removal_events_one_terminal_uniq ON sign_in_removal_events (request_id) WHERE kind <> 'requested';
-- At most one open request per account and provider is judged by the door under the account's lock; this index is its floor
-- for a request that is still open (a `requested` row with no terminal row cannot be expressed as a partial index).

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
