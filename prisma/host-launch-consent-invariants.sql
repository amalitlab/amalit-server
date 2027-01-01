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
