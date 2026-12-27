-- amalit-server#8996 (S5 of #1880): a host's start without a personal token on the host. A person's standing permission
-- for one host of one App (host_launch_consents), and the lineage a credential issued at a launch keeps
-- (worker_session_credentials.lineage_launch_consent_id). The credential stays dark (WORKER_SESSION_CREDENTIAL_ENABLED).
-- expand-safe: the previous image runs against this schema. A new, empty table it never reads; a new nullable column it
-- never writes (its inserts leave it null, which the widened CHECK accepts for a `bind`); the CHECK only widens (every
-- row the previous image writes still passes), and the guard only adds a column it never changes.
-- prod-preflight: required (the brief's), though nothing here refuses on data: the widened CHECK accepts every existing
-- row, which are all `bind` rows with no launch lineage.

-- CreateTable
CREATE TABLE "host_launch_consents" (
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "holder_user_id" TEXT NOT NULL,
    "given_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "withdrawn_at" TIMESTAMP(3),
    "withdrawn_reason" TEXT,
    CONSTRAINT "host_launch_consents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "host_launch_consents_holder_user_id_idx" ON "host_launch_consents"("holder_user_id");

-- CreateIndex
CREATE INDEX "host_launch_consents_app_id_host_id_idx" ON "host_launch_consents"("app_id", "host_id");

-- AddForeignKey
ALTER TABLE "host_launch_consents" ADD CONSTRAINT "host_launch_consents_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "worker_session_credentials" ADD COLUMN "lineage_launch_consent_id" TEXT;

-- CreateIndex
CREATE INDEX "worker_session_credentials_lineage_launch_consent_id_idx" ON "worker_session_credentials"("lineage_launch_consent_id");

-- prisma/host-launch-consent-invariants.sql, verbatim:
-- amalit-server#8996 (S5 of #1880): a person's standing permission for one host of one App to start the workers they
-- hold. One source, shipped verbatim by migration 20261227120000_host_launch_consent (pinned by
-- src/modules/platform/lib/hostLaunchConsent8996.test.ts).

-- The withdrawal is set whole or not at all, with a reason from the closed set.
ALTER TABLE host_launch_consents DROP CONSTRAINT IF EXISTS chk_host_launch_consent_shape;
ALTER TABLE host_launch_consents ADD CONSTRAINT chk_host_launch_consent_shape CHECK (
  (withdrawn_at IS NULL) = (withdrawn_reason IS NULL)
  AND (withdrawn_reason IS NULL OR withdrawn_reason IN ('withdrawn', 'host-removed', 'holder-may-not-hold', 'app-uninstalled'))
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

-- prisma/worker-session-credential-invariants.sql, verbatim:
-- #1880 (S1, S3, S5): a worker session's credential. One source, shipped whole and verbatim by its newest migration,
-- 20261227120000_host_launch_consent (pinned by src/modules/platform/lib/workerSessionCredential1880.test.ts); every
-- statement is idempotent. The earlier migrations carry the versions before S5 (S1: 20261215150000, S3: 20261221100000).
-- After worker-reference-invariants.sql, whose fence function the last trigger uses.

-- The closed sets, and a revocation that is set whole or not at all.
ALTER TABLE worker_session_credentials DROP CONSTRAINT IF EXISTS chk_worker_session_credential_shape;
-- amalit-server#8996 (S5): a `launch` descends from a host launch permission and from nothing else; a `bind` never does.
ALTER TABLE worker_session_credentials ADD CONSTRAINT chk_worker_session_credential_shape CHECK (
  issued_via IN ('bind', 'launch')
  AND (
    (issued_via = 'bind' AND lineage_launch_consent_id IS NULL AND (
      (lineage_kind = 'user-api-key' AND lineage_user_api_key_id IS NOT NULL)
      OR (lineage_kind = 'sign-in' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NOT NULL)
      OR (lineage_kind = 'token' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NULL)))
    OR (issued_via = 'launch' AND lineage_kind = 'launch-consent' AND lineage_launch_consent_id IS NOT NULL
      AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NULL)
  )
  AND (revoked_at IS NULL) = (revoked_reason IS NULL)
  AND (revoked_reason IS NULL OR revoked_reason IN (
    'session-ended', 'session-deleted', 'session-expired', 'session-rebound', 'worker-retired', 'hold-changed',
    'holder-deleted', 'holder-may-not-hold', 'lineage-withdrawn', 'issued-before-switch-on'))
  AND key_hash ~ '^[0-9a-f]{64}$'
  AND length(key_preview) = 4
);

-- The first switch-on is one row, written once: a changed or removed one would end every live credential again.
ALTER TABLE worker_session_credential_switch_on DROP CONSTRAINT IF EXISTS chk_worker_session_credential_switch_on_single;
ALTER TABLE worker_session_credential_switch_on ADD CONSTRAINT chk_worker_session_credential_switch_on_single CHECK (id = 'platform');

-- One live credential per session.
CREATE UNIQUE INDEX IF NOT EXISTS worker_session_credentials_live_session_uniq
  ON worker_session_credentials (session_id) WHERE revoked_at IS NULL;

-- Written once: the only change is the revocation, set once and never cleared or changed.
CREATE OR REPLACE FUNCTION guard_worker_session_credential() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.session_id IS DISTINCT FROM OLD.session_id
      OR NEW.worker_id IS DISTINCT FROM OLD.worker_id OR NEW.app_id IS DISTINCT FROM OLD.app_id
      OR NEW.holder_user_id IS DISTINCT FROM OLD.holder_user_id OR NEW.hold_at IS DISTINCT FROM OLD.hold_at
      OR NEW.key_hash IS DISTINCT FROM OLD.key_hash OR NEW.key_preview IS DISTINCT FROM OLD.key_preview
      OR NEW.issued_via IS DISTINCT FROM OLD.issued_via OR NEW.lineage_kind IS DISTINCT FROM OLD.lineage_kind
      OR NEW.lineage_user_api_key_id IS DISTINCT FROM OLD.lineage_user_api_key_id
      OR NEW.lineage_sign_in_id IS DISTINCT FROM OLD.lineage_sign_in_id OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
      OR NEW.lineage_launch_consent_id IS DISTINCT FROM OLD.lineage_launch_consent_id THEN
    RAISE EXCEPTION 'A worker session credential is written once' USING ERRCODE = '23514', CONSTRAINT = 'chk_worker_session_credential_immutable';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.revoked_reason IS DISTINCT FROM OLD.revoked_reason) THEN
    RAISE EXCEPTION 'A worker session credential is revoked once' USING ERRCODE = '23514', CONSTRAINT = 'chk_worker_session_credential_immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS worker_session_credential_immutable ON worker_session_credentials;
CREATE TRIGGER worker_session_credential_immutable BEFORE UPDATE ON worker_session_credentials
FOR EACH ROW EXECUTE FUNCTION guard_worker_session_credential();

-- The session's end revokes its credential in the same statement, whichever writer ends it (endSession, the MCP end,
-- an agent's close, a host's report, a supersession at bind, the reaper, or a raw update). So does a soft delete.
CREATE OR REPLACE FUNCTION revoke_worker_session_credentials_on_session_end() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE worker_session_credentials
     SET revoked_at = COALESCE(NEW.ended_at, NEW.deleted_at),
         revoked_reason = CASE WHEN NEW.ended_at IS NOT NULL THEN 'session-ended' ELSE 'session-deleted' END
   WHERE session_id = NEW.id AND revoked_at IS NULL;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS revoke_worker_session_credentials_on_end ON sessions;
CREATE TRIGGER revoke_worker_session_credentials_on_end AFTER UPDATE OF ended_at, deleted_at ON sessions
FOR EACH ROW WHEN ((OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL) OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL))
EXECUTE FUNCTION revoke_worker_session_credentials_on_session_end();

-- #1162: the session and the worker are typed references, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "worker_session_credentials";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "worker_session_credentials"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('s:$.session_id', 'w:$.worker_id');
