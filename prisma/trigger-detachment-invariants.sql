-- hadron-internal#267: the record of a trigger switched off after its entry node's Memory was transferred away. Idempotent.
-- The kind is one of the three trigger stores; a re-attach is recorded whole (time and actor together); and at most ONE open
-- row (no re-attach yet) exists per trigger, which is what makes a second detach run a no-op.
ALTER TABLE trigger_detachments DROP CONSTRAINT IF EXISTS chk_trigger_detachments_kind;
ALTER TABLE trigger_detachments ADD CONSTRAINT chk_trigger_detachments_kind CHECK (kind IN ('schedule', 'webhook', 'poll'));
ALTER TABLE trigger_detachments DROP CONSTRAINT IF EXISTS chk_trigger_detachments_reattach_pair;
ALTER TABLE trigger_detachments ADD CONSTRAINT chk_trigger_detachments_reattach_pair CHECK (
  (reattached_at IS NULL) = (reattached_by IS NULL) AND (reattached_at IS NULL) = (reattach_note IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS trigger_detachments_one_open_uniq ON trigger_detachments (kind, trigger_id) WHERE reattached_at IS NULL;
