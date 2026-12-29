-- amalit-server#9212: who paused a Channel member (channel_members.paused_by, paused_by_worker_id). One source, shipped verbatim by
-- migration 20261229120000_channel_member_paused_by_9212 (pinned by
-- src/modules/platform/api/graphql/schema/resolvers.channelMemberPause9212.test.ts). Every statement is idempotent.
--
-- A pause someone else made is ended only by another person who may write the host memory (cor:dmo:090:00, QALU). The record of who
-- paused means something only while the member is paused, so an active row never carries one: the trigger clears it on every write
-- that leaves the row active. That also keeps the previous image safe, which ends a pause by writing `active` alone: its un-pause
-- clears the record, so a pause it makes afterwards has none and reads as paused by someone else, never as the member's own.
CREATE OR REPLACE FUNCTION hadron_channel_member_pause_record() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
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
-- re-created with it. This file sorts after channel-member-invariants.sql, so this definition is the one that stands.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "channel_members";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "channel_members"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id', 'w:$.paused_by_worker_id');
