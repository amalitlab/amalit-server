-- #9333 (server half of amalit-cli#4630): a host reports "cleared" (the conversation cleared in the same process: no stop,
-- no relaunch), no checkpoint required, with a per-host opt-in on the host record (cor:agt:070:01, off by default).
-- Expand-safe: two nullable/defaulted columns; the shape CHECK and the forward-only trigger are widened (every stored row
-- stays valid: a stored `done` has its relaunched_at, a stored phase keeps its rank).
ALTER TABLE context_resets ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMP(3);
ALTER TABLE host_registrations ADD COLUMN IF NOT EXISTS reset_context_enabled BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE context_resets DROP CONSTRAINT IF EXISTS chk_context_resets_shape;
ALTER TABLE context_resets ADD CONSTRAINT chk_context_resets_shape CHECK (
  phase IN ('requested', 'claimed', 'checkpointed', 'stop-granted', 'agent-stopped', 'relaunched', 'cleared', 'done', 'refused', 'failed') AND
  ((phase IN ('refused', 'failed')) = (reason IS NOT NULL)) AND
  (reason IS NULL OR reason IN (
    'DIRTY_TREE', 'UNPUSHED_HEAD', 'BUSY', 'DRAFT_OR_MENU', 'TWO_AGENTS', 'SESSION_CHANGED', 'OTHER_WORK', 'UNAVAILABLE',
    'PAUSED', 'SETTING_OFF', 'NOT_IDLE', 'PROCESS_CHANGED', 'NO_RECOVERY_REF',
    'CHECKPOINT_FAILED', 'STAGING_FAILED', 'CLAIM_LAPSED', 'RELAUNCH_UNVERIFIED', 'RELAUNCH_BLOCKED', 'HOST_UNSUPPORTED',
    'HOST_LOST', 'REPORT_TIMEOUT', 'SESSION_ENDED', 'WORKER_GONE', 'CANCELLED_BY_CLEAR',
    'CLEAR_NOT_STARTED', 'CLEAR_UNVERIFIED', 'RECOVERY_NOT_STARTED')) AND
  ((phase IN ('done', 'refused', 'failed')) = (ended_at IS NOT NULL)) AND
  epoch >= 0 AND
  (stop_lease_ms IS NULL OR stop_lease_ms > 0) AND
  ((stop_granted_at IS NULL) = (stop_lease_ms IS NULL)) AND
  (phase NOT IN ('claimed', 'checkpointed', 'stop-granted', 'agent-stopped', 'relaunched', 'cleared', 'done') OR claimed_at IS NOT NULL) AND
  -- #9333: a reset that cleared in the same process may carry no recovery (no checkpoint is required), so `done` and
  -- `cleared` no longer imply a registration, a stop grant, a stop or a relaunch; `done` implies one of the two endings.
  (phase NOT IN ('checkpointed', 'stop-granted', 'agent-stopped', 'relaunched') OR recovery_registered_at IS NOT NULL) AND
  (phase NOT IN ('stop-granted', 'agent-stopped', 'relaunched') OR stop_granted_at IS NOT NULL) AND
  (phase NOT IN ('agent-stopped', 'relaunched') OR agent_stopped_at IS NOT NULL) AND
  (phase <> 'relaunched' OR relaunched_at IS NOT NULL) AND
  (phase <> 'cleared' OR cleared_at IS NOT NULL) AND
  (phase <> 'done' OR relaunched_at IS NOT NULL OR cleared_at IS NOT NULL) AND
  (cleared_at IS NULL OR (claimed_at IS NOT NULL AND relaunched_at IS NULL AND agent_stopped_at IS NULL AND stop_granted_at IS NULL)) AND
  ((recovery_ref IS NULL) = (recovery_registered_at IS NULL)) AND
  (agent_stopped_at IS NULL OR stop_granted_at IS NOT NULL) AND
  (stop_granted_at IS NULL OR recovery_registered_at IS NOT NULL) AND
  (recovery_registered_at IS NULL OR claimed_at IS NOT NULL) AND
  -- A reset no host could take was never issued, and one issued names its operation.
  ((host_operation_id IS NULL) = (host_id IS NULL)) AND
  (host_id IS NOT NULL OR (phase = 'failed' AND reason = 'HOST_UNSUPPORTED'))
);

CREATE OR REPLACE FUNCTION context_reset_forward_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  rank_old int;
  rank_new int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM apps WHERE id = OLD.app_id) AND EXISTS (SELECT 1 FROM workers WHERE id = OLD.worker_id) THEN
      RAISE EXCEPTION 'A context reset is kept as the record of what was requested' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.id, NEW.app_id, NEW.worker_id, NEW.session_id, NEW.task_id, NEW.host_id, NEW.host_operation_id, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.id, OLD.app_id, OLD.worker_id, OLD.session_id, OLD.task_id, OLD.host_id, OLD.host_operation_id, OLD.requested_at) THEN
    RAISE EXCEPTION 'A context reset''s worker, session, task, host and operation never change' USING ERRCODE = '23514';
  END IF;
  IF OLD.ended_at IS NOT NULL AND (NEW.phase, NEW.reason, NEW.ended_at) IS DISTINCT FROM (OLD.phase, OLD.reason, OLD.ended_at) THEN
    RAISE EXCEPTION 'An ended context reset never moves again' USING ERRCODE = '23514';
  END IF;
  IF NEW.epoch < OLD.epoch THEN
    RAISE EXCEPTION 'A context reset''s epoch never moves back' USING ERRCODE = '23514';
  END IF;
  rank_old := array_position(ARRAY['requested', 'claimed', 'checkpointed', 'stop-granted', 'agent-stopped', 'relaunched', 'cleared', 'done'], OLD.phase);
  rank_new := array_position(ARRAY['requested', 'claimed', 'checkpointed', 'stop-granted', 'agent-stopped', 'relaunched', 'cleared', 'done'], NEW.phase);
  IF rank_old IS NOT NULL AND rank_new IS NOT NULL AND rank_new < rank_old THEN
    RAISE EXCEPTION 'A context reset''s phase only moves forward (was %, now %)', OLD.phase, NEW.phase USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

