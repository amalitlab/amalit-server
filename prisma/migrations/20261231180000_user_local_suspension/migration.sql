-- amalit-server#9738 (Suspend on this server, QAQZ = a). expand-safe: the previous image runs against this schema (it neither
-- reads nor writes the new column, and it writes audit rows with act = 'end-access', the column's default, which the widened
-- CHECK admits). No row is rewritten.
--
-- Old images do not read `users.local_suspended_at`: while an image older than this one serves traffic, a person suspended
-- here is refused only by the images that read the mark (the deploy notes say so).
ALTER TABLE "users" ADD COLUMN "local_suspended_at" TIMESTAMP(3);
ALTER TABLE "user_access_end_audits" ADD COLUMN "act" TEXT NOT NULL DEFAULT 'end-access';

-- prisma/user-access-end-invariants.sql, verbatim (the audit's shape CHECK, now over the act).
-- amalit-server#9637 (End access, QAQZ = a) and #9738 (Suspend on this server): the record of an administrator ending an
-- account's access, suspending it or lifting the suspension is append-only, its reason is trimmed and 1 to 500 code points,
-- and every count is at least 0 (Prisma can model none of these). End access raises the access number, so its record
-- carries one of at least 1; a suspension or a lift ends nothing, so its counts are all 0. One source: migration
-- 20261231090000_user_access_end shipped its first version, 20261231180000_user_local_suspension ships this one verbatim.
ALTER TABLE user_access_end_audits DROP CONSTRAINT IF EXISTS chk_user_access_end_audit_shape;
ALTER TABLE user_access_end_audits ADD CONSTRAINT chk_user_access_end_audit_shape
  CHECK (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 500
    AND act IN ('end-access', 'suspend', 'lift')
    AND access_epoch >= 0 AND (act <> 'end-access' OR access_epoch >= 1)
    AND api_keys >= 0 AND connected_client_keys >= 0 AND worker_credentials >= 0
    AND host_launch_permissions >= 0 AND owned_app_keys >= 0 AND sign_ins >= 0 AND pending_sign_ins >= 0 AND pending_acts >= 0
    AND impersonations >= 0 AND organization_app_keys_listed >= 0
    AND (act = 'end-access' OR (api_keys = 0 AND connected_client_keys = 0 AND worker_credentials = 0
      AND host_launch_permissions = 0 AND owned_app_keys = 0 AND sign_ins = 0 AND pending_sign_ins = 0 AND pending_acts = 0
      AND impersonations = 0 AND organization_app_keys_listed = 0)));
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
