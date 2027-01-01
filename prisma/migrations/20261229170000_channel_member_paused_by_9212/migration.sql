-- amalit-server#9212: who may end a pause on a Channel member (cor:dmo:090:00, QALU = yes, Holger 2026-12-28). Records who paused.
--   channel_members.paused_by            the person who paused the member, or who acted for the Worker that did
--   channel_members.paused_by_worker_id  the Worker that paused, for a worker session's act
-- Both nullable, no default (no table rewrite). Rows paused before this column have no record and read as paused by someone else,
-- the safe reading (gate, issuecomment-8167238970, item 1); nothing is backfilled.
--
-- expand: the previous image runs against this schema. It never reads the new columns and writes `active` alone; the trigger below
-- clears the record whenever a row is active, so its un-pause leaves no stale record behind. Nothing refuses on data.
ALTER TABLE channel_members ADD COLUMN IF NOT EXISTS paused_by TEXT;
ALTER TABLE channel_members ADD COLUMN IF NOT EXISTS paused_by_worker_id TEXT;

-- prisma/channel-member-pause-invariants.sql, verbatim:
-- amalit-server#9212: who paused a Channel member (channel_members.paused_by, paused_by_worker_id). One source, shipped verbatim by
-- migration 20261229170000_channel_member_paused_by_9212 (pinned by
-- src/modules/platform/api/graphql/schema/resolvers.channelMemberPause9212.test.ts). Every statement is idempotent.
--
-- A pause someone else made is ended only by another person who may write the host memory (cor:dmo:090:00, QALU). The record of who
-- paused means something only while the member is paused, so an active row never carries one: the trigger clears it on every write
-- that leaves the row active. That also keeps the previous image safe, which ends a pause by writing `active` alone: its un-pause
-- clears the record, so a pause it makes afterwards has none and reads as paused by someone else, never as the member's own.
--
-- A return keeps a pause (gate item 3; cor:dmo:090:00, Proposed: leaving and joining again doesn't end a pause made by someone else).
-- A removed row that comes back (removed_at set, then cleared) stays paused, with its record, whichever writer brings it back: a
-- person's join or add (`ensureChannelMember`), a register rule written again (`channel_member_add`, security seat AT50.24.1.3,
-- P2-2), or the previous image, whose return writes `active = true`. The one inactive row that is not a pause is a row only a read
-- mark made (#8887: a Worker's row, never added, cannot post, notify NONE, no record of who paused): it comes back active.
CREATE OR REPLACE FUNCTION hadron_channel_member_pause_record() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.removed_at IS NOT NULL AND NEW.removed_at IS NULL AND NOT OLD.active THEN
    IF OLD.worker_id IS NOT NULL AND OLD.added_by IS NULL AND NOT OLD.can_post AND OLD.notify = 'NONE'
       AND OLD.paused_by IS NULL AND OLD.paused_by_worker_id IS NULL THEN
      NEW.active := true;
    ELSE
      NEW.active := false;
    END IF;
  END IF;
  IF NEW.active THEN
    NEW.paused_by := NULL;
    NEW.paused_by_worker_id := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS channel_member_pause_record ON channel_members;
CREATE TRIGGER channel_member_pause_record BEFORE INSERT OR UPDATE ON channel_members
FOR EACH ROW EXECUTE FUNCTION hadron_channel_member_pause_record();

-- #1162 writer fence: paused_by_worker_id names a Worker, so the channel_members fence (channel-member-invariants.sql) is
-- re-created with it. post-push.sql includes this file after channel-member-invariants.sql, and this migration runs after that
-- file's, so this definition is the one that stands.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "channel_members";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "channel_members"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id', 'w:$.paused_by_worker_id');
