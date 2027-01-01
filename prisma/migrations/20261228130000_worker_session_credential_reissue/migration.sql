-- #8997 (S6 of #1880): a lost worker session credential is issued again by a rotation, so the closed sets each gain one
-- value or two: `issued_via` 'reissue' and 'relaunch' (the new credential) and `revoked_reason` 'rotated' (the one it
-- replaced). A host relaunches an open host-launched session's agent with a new operation type, `worker.relaunch`, that a
-- host declares as a capability before it is ever issued one: so the operation-argument function gains its arguments and
-- the capability CHECK gains it (the two blocks at the end, verbatim from prisma/host-operation-invariants.sql and
-- prisma/context-reset-invariants.sql).
-- expand-safe: the previous image runs against this schema (CHECKs and a function that admit more values, which the
-- previous image never writes; no table, column or index changes). The invariants file ships whole, as S5's migration
-- did: every statement in it is idempotent. Nothing here refuses on data: every stored row holds a value of the narrower
-- sets, so it holds the wider ones. prod-preflight: required by the gate; the read-only count is in the pull request.

-- #1880 (S1, S3, S5, S6): a worker session's credential. One source, shipped whole and verbatim by its newest migration,
-- 20261228130000_worker_session_credential_reissue (pinned by src/modules/platform/lib/workerSessionCredential1880.test.ts);
-- every statement is idempotent. The earlier migrations carry the versions before it (S1: 20261215150000, S3:
-- 20261221100000, S5: 20261227120000).
-- After worker-reference-invariants.sql, whose fence function the last trigger uses.

-- The closed sets, and a revocation that is set whole or not at all.
ALTER TABLE worker_session_credentials DROP CONSTRAINT IF EXISTS chk_worker_session_credential_shape;
-- amalit-server#8996 (S5): a `launch` descends from a host launch permission and from nothing else; a `bind` never does.
-- amalit-server#8997 (S6): a lost credential issued again by a rotation is `reissue` (asked with the holder's own login, so
-- a person's lineage, as a `bind`) or `relaunch` (redeemed with a relaunch grant, so the permission's, as a `launch`); the
-- credential it replaced ends `rotated`.
ALTER TABLE worker_session_credentials ADD CONSTRAINT chk_worker_session_credential_shape CHECK (
  issued_via IN ('bind', 'launch', 'reissue', 'relaunch')
  AND (
    (issued_via IN ('bind', 'reissue') AND lineage_launch_consent_id IS NULL AND (
      (lineage_kind = 'user-api-key' AND lineage_user_api_key_id IS NOT NULL)
      OR (lineage_kind = 'sign-in' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NOT NULL)
      OR (lineage_kind = 'token' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NULL)))
    OR (issued_via IN ('launch', 'relaunch') AND lineage_kind = 'launch-consent' AND lineage_launch_consent_id IS NOT NULL
      AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NULL)
  )
  AND (revoked_at IS NULL) = (revoked_reason IS NULL)
  AND (revoked_reason IS NULL OR revoked_reason IN (
    'session-ended', 'session-deleted', 'session-expired', 'session-rebound', 'worker-retired', 'hold-changed',
    'holder-deleted', 'holder-may-not-hold', 'lineage-withdrawn', 'issued-before-switch-on', 'rotated'))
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

CREATE OR REPLACE FUNCTION host_operation_args_ok(op_type text, args jsonb, op_worker_id text) RETURNS boolean
-- amalit-server#8997: its search path pinned in its own CREATE, as a migration newer than the #5096 loop must (guardSearchPath5096).
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$
DECLARE
  required text[];
  optional text[] := '{}';
  k text;
  v jsonb;
BEGIN
  IF jsonb_typeof(args) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  CASE op_type
    WHEN 'worktree.create' THEN required := ARRAY['workerId', 'repo', 'baseBranch', 'branchName', 'label'];
    -- #4230 (S1b, decision G1): a start may carry its assignment's typed launcher profile and its Agent's lifecycle,
    -- never a command.
    -- #4291 (S14): a start whose task names a generic tier carries the tier instead of a model.
    WHEN 'worker.start' THEN required := ARRAY['workerId', 'worktree', 'family']; optional := ARRAY['taskId', 'model', 'effort', 'accountProfile', 'lifecycle', 'tier'];
    WHEN 'worker.deliver' THEN required := ARRAY['workerId', 'sessionId', 'eventId'];
    WHEN 'worker.end' THEN required := ARRAY['workerId', 'sessionId'];
    WHEN 'worktree.remove' THEN required := ARRAY['workerId', 'worktree'];
    -- #2162 (cor:agt:050:27): reset a worker's context, a shed and never a session end.
    -- #4225: the task is named only when there is one (a context-cap reset has none), and the cause is a closed set.
    WHEN 'worker.reset-context' THEN required := ARRAY['workerId', 'sessionId', 'resetId']; optional := ARRAY['taskId', 'cause'];
    -- amalit-server#8997 (S6 of #1880): start an open host-launched session's agent again, on a single-use grant.
    WHEN 'worker.relaunch' THEN required := ARRAY['workerId', 'sessionId'];
    ELSE RETURN false;
  END CASE;
  FOREACH k IN ARRAY required LOOP
    IF NOT args ? k THEN RETURN false; END IF;
  END LOOP;
  FOR k, v IN SELECT * FROM jsonb_each(args) LOOP
    IF NOT (k = ANY (required) OR k = ANY (optional)) THEN RETURN false; END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'string' THEN RETURN false; END IF;
    IF k IN ('workerId', 'sessionId', 'eventId', 'taskId', 'resetId') THEN
      IF NOT (v #>> '{}') ~ '^[A-Za-z0-9_-]{1,64}$' THEN RETURN false; END IF;
    ELSIF k = 'cause' THEN
      IF NOT (v #>> '{}') IN ('task-end', 'context-cap') THEN RETURN false; END IF;
    ELSIF k = 'family' THEN
      IF NOT (v #>> '{}') ~ '^[a-z0-9][a-z0-9._-]{0,63}$' THEN RETURN false; END IF;
    ELSIF op_type = 'worker.start' AND k IN ('effort', 'accountProfile') THEN
      IF NOT (v #>> '{}') ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' THEN RETURN false; END IF;
    -- The model: the one launcher-model grammar the assignment store uses too (host_launcher_model_ok, above).
    ELSIF op_type = 'worker.start' AND k = 'model' THEN
      IF NOT host_launcher_model_ok(v #>> '{}') THEN RETURN false; END IF;
    ELSIF op_type = 'worker.start' AND k = 'lifecycle' THEN
      IF (v #>> '{}') NOT IN ('LONG_LIVED', 'SHORT_LIVED') THEN RETURN false; END IF;
    ELSIF op_type = 'worker.start' AND k = 'tier' THEN
      IF (v #>> '{}') NOT IN ('high', 'mid', 'low') THEN RETURN false; END IF;
    ELSIF NOT host_operation_token_ok(v #>> '{}') THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN args ->> 'workerId' = op_worker_id;
END;
$$;

-- cor:agt:070:01 (Proposed) — a host declares only capability-gated operation types it performs.
ALTER TABLE host_registrations DROP CONSTRAINT IF EXISTS chk_host_registrations_capabilities;
ALTER TABLE host_registrations ADD CONSTRAINT chk_host_registrations_capabilities CHECK (
  capabilities <@ ARRAY['worker.reset-context', 'worker.relaunch']::text[]
);
