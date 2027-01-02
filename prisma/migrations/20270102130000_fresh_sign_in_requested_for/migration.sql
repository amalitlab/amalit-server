-- hadron-internal#302 (cor:aut:030:01, cor:aut:040:09): a fresh sign-in records the step it was requested for, and only that
-- step may spend it. An IdP leg carries its step from the start route to its callback on the pending login state.
--
-- expand-safe: two nullable columns the previous image never reads or writes; it inserts NULL, which both checks allow, and
-- a row it writes (no step) is spent for nothing by this image: the person confirms again. No backfill, no data preflight, no
-- HDPRF: a NULL step is valid, and every existing row is NULL.
-- While both images serve, the previous one may try to spend a row this image wrote for another step: the check refuses that
-- statement (an error for that one request, never a spend), which is the refusal this change exists for.
-- Locks: each ADD COLUMN (nullable, no default) is a catalog change under a brief ACCESS EXCLUSIVE lock; each ADD CONSTRAINT
-- holds ACCESS EXCLUSIVE while it validates its table, and both tables are small (fresh sign-ins are deleted after 24 hours,
-- pending login states after 15 minutes). The function is replaced in place; its trigger is unchanged.
ALTER TABLE "fresh_sign_ins" ADD COLUMN "requested_for" TEXT;
ALTER TABLE "pending_login_states" ADD COLUMN "ceremony_step" TEXT;

-- The checks and the guard below are prisma/fresh-sign-in-invariants.sql's, verbatim.
-- hadron-internal#302 (cor:aut:040:09): the step an IdP leg was started for, carried to its callback. Only on a leg's state,
-- and only one of the steps a fresh sign-in may be spent for; NULL is a leg started for no step.
ALTER TABLE "pending_login_states" DROP CONSTRAINT IF EXISTS "chk_pending_login_ceremony_step";
ALTER TABLE "pending_login_states" ADD CONSTRAINT "chk_pending_login_ceremony_step" CHECK (
  "ceremony_step" IS NULL
  OR ("ceremony_nonce_hash" IS NOT NULL AND "ceremony_step" IN ('register', 'end-window', 'revoke',
    'connect:apple', 'connect:google', 'connect:github', 'disconnect:apple', 'disconnect:google', 'disconnect:github'))
);

-- hadron-internal#302 (cor:aut:030:01, cor:aut:040:09): the step a fresh sign-in was requested for, and the only step it may be
-- spent for. NULL is a row requested for no step (or before the step was stored): the server spends it for nothing, and it
-- stays valid here so the rows written before this check need no backfill.
ALTER TABLE "fresh_sign_ins" DROP CONSTRAINT IF EXISTS "chk_fresh_sign_in_requested_for";
ALTER TABLE "fresh_sign_ins" ADD CONSTRAINT "chk_fresh_sign_in_requested_for" CHECK (
  ("requested_for" IS NULL OR "requested_for" IN ('register', 'end-window', 'revoke',
    'connect:apple', 'connect:google', 'connect:github', 'disconnect:apple', 'disconnect:google', 'disconnect:github'))
  AND ("requested_for" IS NULL OR "consumed_for" IS NULL OR "consumed_for" = "requested_for")
);

CREATE OR REPLACE FUNCTION hadron_guard_fresh_sign_in() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE db_now timestamp(3) := (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.confirmed_at IS NOT NULL OR NEW.consumed_at IS NOT NULL OR NEW.consumed_for IS NOT NULL THEN
      RAISE EXCEPTION 'A fresh sign-in begins unconfirmed and unspent' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := db_now;
    IF NEW.signed_in_at IS NOT NULL THEN NEW.signed_in_at := db_now; END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.id, NEW.user_id, NEW.method, NEW.browser_nonce_hash, NEW.leg_hash, NEW.created_at, NEW.expires_at, NEW.requested_for)
    IS DISTINCT FROM ROW(OLD.id, OLD.user_id, OLD.method, OLD.browser_nonce_hash, OLD.leg_hash, OLD.created_at, OLD.expires_at, OLD.requested_for) THEN
    RAISE EXCEPTION 'Fresh sign-in identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF (OLD.signed_in_at IS NOT NULL AND NEW.signed_in_at IS DISTINCT FROM OLD.signed_in_at)
    OR (OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at)
    OR (OLD.consumed_at IS NOT NULL AND ROW(NEW.consumed_at, NEW.consumed_for) IS DISTINCT FROM ROW(OLD.consumed_at, OLD.consumed_for)) THEN
    RAISE EXCEPTION 'Fresh sign-in times are set once' USING ERRCODE = '23514';
  END IF;
  IF OLD.signed_in_at IS NULL AND NEW.signed_in_at IS NOT NULL THEN NEW.signed_in_at := db_now; END IF;
  IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL THEN NEW.confirmed_at := db_now; END IF;
  IF OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL THEN NEW.consumed_at := db_now; END IF;
  RETURN NEW;
END $$;
