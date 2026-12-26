-- #8679 (cor:agt:100:03): when a worker last posted to a channel through its own live session, beside last_checked_at.
-- Expand-safe: a nullable column with no default and no backfill. The previous image never writes it, so during a rollout a
-- post can go unrecorded: the result is an alarm, never a missed one.
ALTER TABLE "channel_read_states" ADD COLUMN IF NOT EXISTS "last_responded_at" TIMESTAMP(3);
