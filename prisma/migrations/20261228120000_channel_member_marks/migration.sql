-- amalit-server#8886 (#6382 piece 2, slice C3a): the read mark moves onto the Channel member row. Additive and expand-safe: no column or
-- table changes; a function and a trigger on `channel_read_states` that keep `channel_members` current from every write to it, then one
-- copy of what is already there. An older release still running keeps writing `channel_read_states` and the trigger carries each write
-- over, so a rollback of the readers finds both homes current. The copy is idempotent (the mark only goes up; a second run changes nothing).
-- Production: about 200 rows, one of them an Agent-in-App cursor (the plan's counts); the dry run is scripts/db/channel-member-marks-dry-run-8886.sql.

-- prisma/channel-member-marks-invariants.sql, verbatim:
-- amalit-server#8886 (#6382 piece 2, slice C3a): the read mark lives on the Channel member row (plan B1, B6). One source, shipped verbatim
-- by migration 20261228120000_channel_member_marks (pinned by src/modules/team/lib/tickers/channelMemberMarks8886.test.ts). Every statement is
-- idempotent. After channel-member-invariants.sql.
--
-- Until the contract slice (C8) both homes are written: `channel_read_states` stays current as the backup a rollback needs, and
-- `channel_members` carries the same four mark columns (B6), which every reader reads. ONE function makes the member row from the old
-- row, and a trigger calls it for every write to the old table, so no writer (in this code, in an older release still running, or in a
-- script) can write the one home and not the other, and both land in the writer's own transaction.
--
-- The mark only goes up (the higher of the two wins; a lower write changes neither home). A Worker's own row mirrors its check and
-- response times. An Agent-in-App cursor, which the corpus rules nothing about (cor:dmo:090:06; built as the plan's rule, Proposed, for
-- Holger), goes to the member row of that Agent's first Worker in the App, the oldest not retired, raising its mark and nothing else;
-- an Agent with no such Worker writes no member row.

CREATE OR REPLACE FUNCTION channel_member_mark_from_read_state(rs channel_read_states)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE target text;
BEGIN
  IF rs.worker_id IS NOT NULL THEN
    target := rs.worker_id;
  ELSE
    SELECT w.id INTO target FROM workers w
      WHERE w.agent_id = rs.agent_id AND w.app_id = rs.app_id AND w.retired_at IS NULL
      ORDER BY w.created_at, w.id LIMIT 1;
    IF target IS NULL THEN RETURN; END IF;
  END IF;
  INSERT INTO channel_members AS cm
    (id, channel_id, worker_id, last_seen_seq, channel_incarnation, last_checked_at, last_responded_at, updated_at, active, can_post, notify)
  VALUES (
    gen_random_uuid()::text, rs.channel_id, target, rs.last_seen_seq, rs.channel_incarnation,
    CASE WHEN rs.worker_id IS NOT NULL THEN rs.last_checked_at END,
    CASE WHEN rs.worker_id IS NOT NULL THEN rs.last_responded_at END,
    rs.updated_at,
    -- A row a mark makes is NOT a membership (security P2-1): a deliberate writer (C3b/C4) sets these, and the conflict arm below never touches them.
    false, false, 'NONE')
  ON CONFLICT (channel_id, worker_id) DO UPDATE SET
    -- the label follows the mark: a raise records the incarnation it was raised under, an equal or lower mark never relabels it
    channel_incarnation = CASE WHEN EXCLUDED.last_seen_seq > cm.last_seen_seq THEN EXCLUDED.channel_incarnation ELSE cm.channel_incarnation END,
    last_seen_seq = GREATEST(cm.last_seen_seq, EXCLUDED.last_seen_seq),
    last_checked_at = CASE WHEN rs.worker_id IS NOT NULL THEN rs.last_checked_at ELSE cm.last_checked_at END,
    last_responded_at = CASE WHEN rs.worker_id IS NOT NULL THEN rs.last_responded_at ELSE cm.last_responded_at END,
    updated_at = CASE WHEN rs.worker_id IS NOT NULL THEN rs.updated_at ELSE GREATEST(cm.updated_at, rs.updated_at) END
  WHERE cm.last_seen_seq < EXCLUDED.last_seen_seq
     OR (rs.worker_id IS NOT NULL AND (
          cm.last_checked_at IS DISTINCT FROM rs.last_checked_at
       OR cm.last_responded_at IS DISTINCT FROM rs.last_responded_at
       OR cm.updated_at IS DISTINCT FROM rs.updated_at));
END;
$$;

CREATE OR REPLACE FUNCTION channel_member_mark_trigger_8886()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM channel_member_mark_from_read_state(NEW);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS channel_member_mark_8886 ON "channel_read_states";
CREATE TRIGGER channel_member_mark_8886 AFTER INSERT OR UPDATE ON "channel_read_states"
  FOR EACH ROW EXECUTE FUNCTION channel_member_mark_trigger_8886();

-- The copy: every row already there, through the same function the trigger calls.
SELECT channel_member_mark_from_read_state(rs) FROM channel_read_states rs ORDER BY rs.channel_id, rs.id;
