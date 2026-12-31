-- amalit-server#9637 (End access, QAQZ = a) and #9738 (Suspend on this server): the record of an administrator ending an
-- account's access, suspending it or lifting the suspension is append-only, its reason is trimmed and 1 to 500 code points,
-- and every count is at least 0 (Prisma can model none of these). End access raises the access number, so its record
-- carries one of at least 1; a suspension or a lift ends nothing, so its counts are all 0. One source: migration
-- 20261231090000_user_access_end shipped its first version (with the users CHECK, now in user-access-epoch-invariants.sql),
-- 20261231180000_user_local_suspension ships this one verbatim.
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
