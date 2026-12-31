-- amalit-server#9637 (End access, QAQZ = a, Holger 2026-12-30): a platform administrator ends an account's sign-ins and keys
-- without deleting it. Each account gets an access number that only goes up; a sign-in token carries the number its account
-- had when it was signed (claim `ae`, none counts as 0) and is refused once the account's number is higher. The act is
-- recorded in an append-only audit, and a notice to the person waits for the sender. It also ends the person's host launch
-- permissions, with a new reason `access-ended` (the CHECK below widens; old rows stay valid, the previous image never writes it).
--
-- expand-safe: the previous image runs against this schema (a new column with a default nothing of the previous image reads or
-- writes, and two new tables it never touches; no data is rewritten, so nothing refuses on data and no preflight is owed). An
-- image from before this change does not check the number: while one still runs, during a deploy or after a rollback, it
-- accepts an ended sign-in token until the token expires (API keys stay revoked). A token it signs carries no number and so
-- counts as 0: an account whose access was ended has to sign in again once a new image serves it.
ALTER TABLE "users" ADD COLUMN "access_epoch" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "user_access_end_audits" (
    "id" TEXT NOT NULL,
    "actor_user_id" TEXT NOT NULL,
    "target_user_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "access_epoch" INTEGER NOT NULL,
    "api_keys" INTEGER NOT NULL,
    "connected_client_keys" INTEGER NOT NULL,
    "worker_credentials" INTEGER NOT NULL,
    "host_launch_permissions" INTEGER NOT NULL,
    "owned_app_keys" INTEGER NOT NULL,
    "sign_ins" INTEGER NOT NULL,
    "pending_sign_ins" INTEGER NOT NULL,
    "pending_acts" INTEGER NOT NULL,
    "impersonations" INTEGER NOT NULL,
    "organization_app_keys_listed" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_access_end_audits_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "user_access_end_audits_target_user_id_created_at_idx" ON "user_access_end_audits"("target_user_id", "created_at");
CREATE INDEX "user_access_end_audits_created_at_idx" ON "user_access_end_audits"("created_at");

CREATE TABLE "user_access_end_notices" (
    "audit_id" TEXT NOT NULL,
    "status" "UserDeletionNoticeStatus" NOT NULL DEFAULT 'PENDING',
    "recipient_ciphertext" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_until" TIMESTAMP(3),
    "claim_token" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_access_end_notices_pkey" PRIMARY KEY ("audit_id")
);
CREATE INDEX "user_access_end_notices_status_idx" ON "user_access_end_notices"("status");
ALTER TABLE "user_access_end_notices" ADD CONSTRAINT "user_access_end_notices_audit_id_fkey"
  FOREIGN KEY ("audit_id") REFERENCES "user_access_end_audits"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The checks and the append-only trigger: prisma/user-access-end-invariants.sql, verbatim.
-- amalit-server#9637 (End access, QAQZ = a): the record of an administrator ending an account's access is append-only, its
-- reason is trimmed and 1 to 500 code points, and every count is at least 0 (Prisma can model none of these). One source,
-- shared verbatim with migration 20261231090000_user_access_end.
ALTER TABLE user_access_end_audits DROP CONSTRAINT IF EXISTS chk_user_access_end_audit_shape;
ALTER TABLE user_access_end_audits ADD CONSTRAINT chk_user_access_end_audit_shape
  CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 500
    AND access_epoch >= 1 AND api_keys >= 0 AND connected_client_keys >= 0 AND worker_credentials >= 0
    AND host_launch_permissions >= 0 AND owned_app_keys >= 0 AND sign_ins >= 0 AND pending_sign_ins >= 0 AND pending_acts >= 0
    AND impersonations >= 0 AND organization_app_keys_listed >= 0);
CREATE OR REPLACE FUNCTION hadron_user_access_end_audit_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'user_access_end_audits is append-only';
END $$;
DROP TRIGGER IF EXISTS user_access_end_audits_immutable ON user_access_end_audits;
CREATE TRIGGER user_access_end_audits_immutable
  BEFORE UPDATE OR DELETE ON user_access_end_audits
  FOR EACH ROW EXECUTE FUNCTION hadron_user_access_end_audit_immutable();
-- The access number only goes up: a sign-in token is judged against it, so lowering it would revive ended tokens.
ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_access_epoch;
-- NOT VALID, then VALIDATE: the scan of users runs in VALIDATE, which on its own takes only SHARE UPDATE EXCLUSIVE.
-- Inside one transaction with the ADD (as in the migration) the ADD's ACCESS EXCLUSIVE lock is held to the commit anyway;
-- the split shortens the lock only where the statements run on their own (post-push).
ALTER TABLE users ADD CONSTRAINT chk_users_access_epoch CHECK (access_epoch >= 0) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT chk_users_access_epoch;

-- The host launch permission's reasons, widened by `access-ended`: prisma/host-launch-consent-invariants.sql, verbatim.
-- amalit-server#8996 (S5 of #1880): a person's standing permission for one host of one App to start the workers they
-- hold. One source, shipped verbatim by migration 20261227120000_host_launch_consent and, with `access-ended` added to the
-- reasons (amalit-server#9637, End access), by migration 20261231090000_user_access_end (pinned by
-- src/composition/test/hostLaunchConsent8996.test.ts).

-- The withdrawal is set whole or not at all, with a reason from the closed set.
ALTER TABLE host_launch_consents DROP CONSTRAINT IF EXISTS chk_host_launch_consent_shape;
ALTER TABLE host_launch_consents ADD CONSTRAINT chk_host_launch_consent_shape CHECK (
  (withdrawn_at IS NULL) = (withdrawn_reason IS NULL)
  AND (withdrawn_reason IS NULL OR withdrawn_reason IN ('withdrawn', 'host-removed', 'holder-may-not-hold', 'app-uninstalled', 'access-ended'))
  AND length(host_id) > 0
);

-- At most one live permission per (App, host, person). Giving it again after a withdrawal is a new row.
CREATE UNIQUE INDEX IF NOT EXISTS host_launch_consents_live_uniq
  ON host_launch_consents (app_id, host_id, holder_user_id) WHERE withdrawn_at IS NULL;

-- Written once: the only change is the withdrawal, set once and never cleared or changed (a withdrawal is final).
CREATE OR REPLACE FUNCTION guard_host_launch_consent() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.app_id IS DISTINCT FROM OLD.app_id OR NEW.host_id IS DISTINCT FROM OLD.host_id
      OR NEW.holder_user_id IS DISTINCT FROM OLD.holder_user_id OR NEW.given_at IS DISTINCT FROM OLD.given_at THEN
    RAISE EXCEPTION 'A host launch permission is written once' USING ERRCODE = '23514', CONSTRAINT = 'chk_host_launch_consent_immutable';
  END IF;
  IF OLD.withdrawn_at IS NOT NULL AND (NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at OR NEW.withdrawn_reason IS DISTINCT FROM OLD.withdrawn_reason) THEN
    RAISE EXCEPTION 'A host launch permission is withdrawn once' USING ERRCODE = '23514', CONSTRAINT = 'chk_host_launch_consent_immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS host_launch_consent_immutable ON host_launch_consents;
CREATE TRIGGER host_launch_consent_immutable BEFORE UPDATE ON host_launch_consents
FOR EACH ROW EXECUTE FUNCTION guard_host_launch_consent();
