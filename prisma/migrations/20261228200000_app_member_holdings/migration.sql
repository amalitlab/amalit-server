ALTER TABLE memories ADD COLUMN app_member_holding boolean NOT NULL DEFAULT false;
-- Canonical holdings are separate from arbitrary owner-created memories.
ALTER TABLE memories DROP CONSTRAINT IF EXISTS chk_app_member_holding;
ALTER TABLE memories ADD CONSTRAINT chk_app_member_holding CHECK (
  NOT app_member_holding OR (app_id IS NOT NULL AND user_id IS NOT NULL
    AND class IN ('personal', 'private'))
);
CREATE UNIQUE INDEX IF NOT EXISTS memories_app_member_holding_unique
  ON memories(app_id, user_id) WHERE app_member_holding AND deleted_at IS NULL;
