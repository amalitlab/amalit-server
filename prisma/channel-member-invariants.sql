-- amalit-server#8885 (#6382 piece 2, slice C1): a participant's membership of a Channel. One source, shipped verbatim by
-- migration 20261228040000_channel_member (pinned by src/modules/platform/lib/channelMember8885.test.ts). Every statement
-- is idempotent. After worker-reference-invariants.sql, whose fence function the trigger uses.

-- A member is a person or a Worker: exactly one of the two. A scripted Worker's state lives on a Worker's row only.
ALTER TABLE channel_members DROP CONSTRAINT IF EXISTS chk_channel_member_participant;
ALTER TABLE channel_members ADD CONSTRAINT chk_channel_member_participant CHECK (num_nonnulls(user_id, worker_id) = 1);
ALTER TABLE channel_members DROP CONSTRAINT IF EXISTS chk_channel_member_script_state;
ALTER TABLE channel_members ADD CONSTRAINT chk_channel_member_script_state CHECK (script_state IS NULL OR worker_id IS NOT NULL);

-- #1162: the member's worker column is a typed Worker reference, so it sits under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "channel_members";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "channel_members"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');
