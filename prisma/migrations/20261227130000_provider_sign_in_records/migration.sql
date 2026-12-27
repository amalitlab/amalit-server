-- amalit-server#9061 (cor:aut:030:01): when and how each provider sign-in came to an account, and the fresh sign-in's
-- connect and disconnect steps.
-- expand-safe: the previous image runs against this schema. It adds a table the old code never reads and only widens
-- the values fresh_sign_ins.consumed_for may take.
-- No backfill: a sign-in with no row existed before dates were kept (no date; how it came is unknown).

CREATE TABLE "provider_sign_in_records" (
    "user_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'::text),
    "added_via" TEXT NOT NULL,

    CONSTRAINT "provider_sign_in_records_pkey" PRIMARY KEY ("user_id","provider")
);
ALTER TABLE "provider_sign_in_records" ADD CONSTRAINT "provider_sign_in_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "provider_link_legs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "browser_nonce_hash" TEXT NOT NULL,
    "subject" TEXT,
    "leg_hash" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'::text),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "attached_at" TIMESTAMP(3),

    CONSTRAINT "provider_link_legs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "provider_link_legs_browser_nonce_hash_key" ON "provider_link_legs"("browser_nonce_hash");
CREATE UNIQUE INDEX "provider_link_legs_leg_hash_key" ON "provider_link_legs"("leg_hash");
CREATE INDEX "provider_link_legs_created_at_idx" ON "provider_link_legs"("created_at");
ALTER TABLE "provider_link_legs" ADD CONSTRAINT "provider_link_legs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- amalit-server#9061 (cor:aut:030:01): the closed sets of a provider sign-in's record.
ALTER TABLE "provider_sign_in_records" DROP CONSTRAINT IF EXISTS "chk_provider_sign_in_record";
ALTER TABLE "provider_sign_in_records" ADD CONSTRAINT "chk_provider_sign_in_record" CHECK (
  "provider" IN ('apple', 'google', 'github')
  AND "added_via" IN ('signup', 'provider_fresh_sign_in', 'emailed_link', 'merge', 'email_match', 'helped', 'unknown')
);
ALTER TABLE "provider_link_legs" DROP CONSTRAINT IF EXISTS "chk_provider_link_leg";
ALTER TABLE "provider_link_legs" ADD CONSTRAINT "chk_provider_link_leg" CHECK (
  "provider" IN ('apple', 'google')
  AND "method" IN ('github', 'google', 'apple', 'email')
  AND "browser_nonce_hash" ~ '^[0-9a-f]{64}$'
  AND ("subject" IS NULL) = ("leg_hash" IS NULL)
  AND ("attached_at" IS NULL OR "subject" IS NOT NULL)
);

-- #1631 PR1b slice 2 / cor:aut:040:09: fresh-sign-in invariants. One source, shared verbatim with migration
-- 20261021080000_fresh_sign_ins (pinned by src/lib/passkeys/freshSignIn1631.test.ts).
ALTER TABLE "pending_login_states" DROP CONSTRAINT IF EXISTS "chk_pending_login_ceremony";
ALTER TABLE "pending_login_states" ADD CONSTRAINT "chk_pending_login_ceremony" CHECK (
  "ceremony_nonce_hash" IS NULL
  OR ("ceremony_nonce_hash" ~ '^[0-9a-f]{64}$' AND "return_to" IS NULL AND "client_state" IS NULL)
);

ALTER TABLE "fresh_sign_ins" DROP CONSTRAINT IF EXISTS "chk_fresh_sign_in_shape";
ALTER TABLE "fresh_sign_ins" ADD CONSTRAINT "chk_fresh_sign_in_shape" CHECK (
  "method" IN ('github', 'google', 'apple', 'email')
  AND "browser_nonce_hash" ~ '^[0-9a-f]{64}$' AND "leg_hash" ~ '^[0-9a-f]{64}$'
  AND "expires_at" > "created_at"
  -- An IdP leg is proved at its callback; the email leg is proved at the confirming POST, so it has no
  -- sign-in time until then.
  AND ("method" = 'email' OR "signed_in_at" IS NOT NULL)
  AND ("confirmed_at" IS NULL OR ("signed_in_at" IS NOT NULL AND "confirmed_at" >= "signed_in_at"))
  AND (("consumed_at" IS NULL AND "consumed_for" IS NULL)
    OR ("consumed_at" IS NOT NULL AND "confirmed_at" IS NOT NULL AND "consumed_at" >= "confirmed_at"
      AND "consumed_for" IS NOT NULL AND "consumed_for" IN ('register', 'end-window', 'revoke',
        'connect:apple', 'connect:google', 'connect:github', 'disconnect:apple', 'disconnect:google', 'disconnect:github')))
  -- cor:aut:040:09: a magic link is never fresh enough to revoke.
  AND NOT ("method" = 'email' AND "consumed_for" = 'revoke')
);

-- Times come from the database clock, whatever the statement wrote; set-once columns move only from null;
-- identity never changes.
CREATE OR REPLACE FUNCTION hadron_guard_fresh_sign_in() RETURNS trigger
LANGUAGE plpgsql AS $$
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
  IF ROW(NEW.id, NEW.user_id, NEW.method, NEW.browser_nonce_hash, NEW.leg_hash, NEW.created_at, NEW.expires_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.user_id, OLD.method, OLD.browser_nonce_hash, OLD.leg_hash, OLD.created_at, OLD.expires_at) THEN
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
DROP TRIGGER IF EXISTS fresh_sign_in_guard ON fresh_sign_ins;
CREATE TRIGGER fresh_sign_in_guard BEFORE INSERT OR UPDATE ON fresh_sign_ins
FOR EACH ROW EXECUTE FUNCTION hadron_guard_fresh_sign_in();
