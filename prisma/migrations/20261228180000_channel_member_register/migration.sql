-- amalit-server#8887 (#6382 piece 2, slice C3b): the register's rules become Channel member rows. Additive and expand-safe: no column or
-- table changes; seven functions, a trigger on `register_entries` and a replacement of the C3a mark function (a row a mark makes is now a
-- LEFT row, not a paused member), then two data steps. The register keeps its rows (`register_entries` stays written until C8, B1), and the
-- trigger carries every write to it onto the member rows, so a release still running and a rollback of the readers both find both homes
-- current.
-- Data steps, both idempotent (a second run changes nothing):
--   1. a row a read mark made (inactive, cannot post, notify NONE, no adder, not removed: C3a's exact shape) becomes a left row;
--   2. every live rule is expanded to a member row per Worker it covers now (App rule: that App's Workers; organization rule: the Workers of
--      that organization's Apps, plan Q12), notify from the winning rule, the read mark as it stands (0 for a Worker that never read it).
-- Production: about 194 rules (App-owned, none for an organization, none for everyone) and about 200 mark-made rows; the dry run is
-- scripts/db/channel-member-register-dry-run-8887.sql.

-- prisma/channel-member-register-invariants.sql, verbatim:
-- amalit-server#8887 (#6382 piece 2, slice C3b): the register's rules become Channel member rows (plan B1, B7, 5.6). One source, shipped
-- verbatim by migration 20261228180000_channel_member_register (pinned by src/modules/team/lib/tickers/channelMemberRegister8887.test.ts). Every
-- statement is idempotent. After channel-member-marks-invariants.sql, whose function it replaces.
--
-- 1. A row a read mark makes is NOT a membership. C3a made such rows active = false, can_post = false, notify NONE; C4's reads list a
--    row by `removed_at IS NULL`, and its `ensureChannelMember` treats such a row as a member, so those rows would have read as paused
--    members. A mark-only row now carries `removed_at` (the time of the mark, `removed_by` NULL) and so is exactly what a left row is:
--    not a member, with its read mark kept, and a join or an add brings it back with the mark.
-- 2. `channel_member_add` makes a Worker an active member of a Channel (or brings a left or mark-only row back), under the Channel's
--    row lock; a new row's mark starts at the head when asked.
-- 3. `channel_member_from_rules` decides a Worker's standing on a Channel from the live register rules that cover it (the winning rule:
--    App over organization, then Worker over Agent over everyone, then the earliest; the rank `resolveRegister` always used) and makes
--    that member. `channel_member_after_rule_change` is the same, and ends the membership when no live rule covers the Worker any more.
-- 4. `channel_member_rule_workers` names the Workers a rule covers now: not retired, named (an install-made nameless Worker joins
--    nothing, B7), in a live App of the rule's owner (an organization rule: every App of that organization; the register never grants,
--    so a Worker whose memory is not readable is still a member that reads and posts nothing).
--
-- 5. A trigger on `register_entries` (INSERT, UPDATE or DELETE) applies the written rule to the Workers it covers in the writer's own
--    transaction (B1: both homes are written until C8): the register's write doors, the install row, an older release still running,
--    a script and a test seed all land in the member rows through the ONE function the migration's copy uses. A new member's mark is
--    whatever a read state already holds (the doors seed the Channel's head into `channel_read_states` first, as they always did), else
--    0. A rule that is deleted (or deleted by an uninstall) ends the membership of a Worker no other live rule covers; the row stays
--    with its read mark. Casting and first naming add a Worker to the App's default Channel in code (B7); nothing else adds a Worker.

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
    (id, channel_id, worker_id, last_seen_seq, channel_incarnation, last_checked_at, last_responded_at, updated_at, active, can_post, notify, removed_at)
  VALUES (
    gen_random_uuid()::text, rs.channel_id, target, rs.last_seen_seq, rs.channel_incarnation,
    CASE WHEN rs.worker_id IS NOT NULL THEN rs.last_checked_at END,
    CASE WHEN rs.worker_id IS NOT NULL THEN rs.last_responded_at END,
    rs.updated_at,
    -- A row a mark makes is not a member (security P2-1 on #9184; #8887): left, with its mark. The conflict arm below never touches these.
    false, false, 'NONE', rs.updated_at)
  ON CONFLICT (channel_id, worker_id) DO UPDATE SET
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

-- Make `p_worker` an active member of the Channel, or bring a left or mark-only row back (its read mark kept). A row a person removed
-- or left (removed_by set) stays removed. A live row keeps what a person set on it (pause, notify, can_post) unless `p_set`, which only
-- a write to the rule's own settings asks for; a second call changes nothing. A new row's mark starts at the Channel's head when
-- `p_at_head` (a Worker added now is not handed the history as unread), else at 0 (the step copies rules, not a moment).
CREATE OR REPLACE FUNCTION channel_member_add(
  p_worker text, p_channel text, p_notify "ChannelNotify", p_can_post boolean, p_at_head boolean, p_set boolean, p_added_by text
) RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE head integer; inc integer; now_utc timestamp(3) := (now() AT TIME ZONE 'UTC');
BEGIN
  SELECT c.last_seq, c.incarnation INTO head, inc FROM channels c WHERE c.id = p_channel FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO channel_members AS cm
    (id, channel_id, worker_id, notify, can_post, active, last_seen_seq, channel_incarnation, added_by, updated_at)
  VALUES (
    gen_random_uuid()::text, p_channel, p_worker, p_notify, p_can_post, true,
    CASE WHEN p_at_head THEN head ELSE 0 END, CASE WHEN p_at_head THEN inc END, p_added_by, now_utc)
  ON CONFLICT (channel_id, worker_id) DO UPDATE SET
    notify = CASE WHEN cm.removed_at IS NOT NULL OR p_set THEN EXCLUDED.notify ELSE cm.notify END,
    can_post = CASE WHEN cm.removed_at IS NOT NULL OR p_set THEN EXCLUDED.can_post ELSE cm.can_post END,
    active = CASE WHEN cm.removed_at IS NOT NULL THEN true ELSE cm.active END,
    removed_at = NULL, removed_by = NULL,
    added_by = COALESCE(cm.added_by, EXCLUDED.added_by),
    -- A row only a read mark made, never read through and never added, has no position of its own to keep: added at the head, it
    -- starts there (first naming of a Worker an install seeded). Any other returning row keeps its mark.
    last_seen_seq = CASE WHEN p_at_head AND cm.removed_at IS NOT NULL AND cm.added_by IS NULL
                              AND cm.last_checked_at IS NULL AND cm.last_responded_at IS NULL
                         THEN GREATEST(cm.last_seen_seq, head) ELSE cm.last_seen_seq END,
    channel_incarnation = CASE WHEN p_at_head AND cm.removed_at IS NOT NULL AND cm.added_by IS NULL
                                    AND cm.last_checked_at IS NULL AND cm.last_responded_at IS NULL
                               THEN inc ELSE cm.channel_incarnation END,
    updated_at = EXCLUDED.updated_at
  -- A row a person removed or left (removed_by set) is not brought back here: only an add through the Channel's own door does that. The
  -- rows this brings back are mark-only rows and rows a rule ended, neither of which names a remover.
  WHERE cm.removed_by IS NULL
    AND (cm.removed_at IS NOT NULL
      OR (p_set AND (cm.notify IS DISTINCT FROM EXCLUDED.notify OR cm.can_post IS DISTINCT FROM EXCLUDED.can_post)));
END;
$$;

-- The Workers a register rule covers now (see the header). `e` need not be live: the caller decides that.
CREATE OR REPLACE FUNCTION channel_member_rule_workers(e register_entries)
RETURNS SETOF text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT w.id FROM workers w JOIN apps a ON a.id = w.app_id
  WHERE a.deleted_at IS NULL AND w.retired_at IS NULL AND w.name IS NOT NULL
    AND ((e.app_id IS NOT NULL AND w.app_id = e.app_id)
      OR (e.organization_id IS NOT NULL AND a.organization_id = e.organization_id))
    AND (e.attendee_worker_id IS NULL OR w.id = e.attendee_worker_id)
    AND (e.attendee_agent_id IS NULL OR w.agent_id = e.attendee_agent_id)
  ORDER BY w.id
$$;

-- The Worker's standing on the Channel from the live rules that cover it: true when one does (and the member is made or updated from
-- the winner: notify NONE for a POST row, MENTIONS for a mention-only row, else ALL; can_post true: the register never granted), false
-- when none does (nothing is changed).
-- The organization of an App. Its own function: the check that refuses to drop apps.role (migration 20261222010000) reads any function
-- body naming both of those words, and the rule function below names the register's own `role` column.
CREATE OR REPLACE FUNCTION channel_member_org_of_app(p_app text)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT a.organization_id FROM apps a WHERE a.id = p_app
$$;

CREATE OR REPLACE FUNCTION channel_member_from_rules(p_worker text, p_channel text, p_at_head boolean, p_set_rule text, p_added_by text)
RETURNS boolean LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE w workers; org text; r register_entries;
BEGIN
  SELECT * INTO w FROM workers WHERE id = p_worker;
  IF NOT FOUND THEN RETURN false; END IF;
  org := channel_member_org_of_app(w.app_id);
  SELECT e.* INTO r FROM register_entries e
    WHERE e.channel_id = p_channel AND e.deleted_at IS NULL
      AND (e.attendee_worker_id = w.id
        OR ((e.app_id = w.app_id OR (org IS NOT NULL AND e.organization_id = org))
            AND (e.attendee_agent_id = w.agent_id OR (e.attendee_worker_id IS NULL AND e.attendee_agent_id IS NULL))))
    ORDER BY (CASE WHEN e.app_id IS NOT NULL THEN 0 ELSE 10 END)
           + (CASE WHEN e.attendee_worker_id IS NOT NULL THEN 0 WHEN e.attendee_agent_id IS NOT NULL THEN 1 ELSE 2 END),
             e.created_at, e.id
    LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM channel_member_add(
    p_worker, p_channel,
    (CASE WHEN r.role = 'POST' THEN 'NONE' WHEN r.mention_only THEN 'MENTIONS' ELSE 'ALL' END)::"ChannelNotify",
    true, p_at_head, (p_set_rule IS NOT NULL AND r.id = p_set_rule), p_added_by);
  RETURN true;
END;
$$;

-- After a register rule was written, changed or deleted: the Worker's standing from what is live now; a Worker no live rule covers
-- leaves the Channel (the row stays, with its read mark; no remover is recorded, so a rule can bring it back and a person's removal, which
-- names one, stays).
CREATE OR REPLACE FUNCTION channel_member_after_rule_change(p_worker text, p_channel text, p_actor text, p_set_rule text)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT channel_member_from_rules(p_worker, p_channel, false, p_set_rule, p_actor) THEN
    UPDATE channel_members SET removed_at = (now() AT TIME ZONE 'UTC'), updated_at = (now() AT TIME ZONE 'UTC')
      WHERE channel_id = p_channel AND worker_id = p_worker AND removed_at IS NULL;
  END IF;
END;
$$;

-- A Worker moved to another Agent (changeWorkerAgent): it becomes a member of the Channels the live rules now give it, a new row starting
-- at the Channel's head and a row it has keeping its mark (an unused mark-only row starts at the head, see channel_member_add), and
-- it leaves the Channels only its old Agent's rules gave it. A membership no rule ever made (a cast's default Channel) is not touched.
CREATE OR REPLACE FUNCTION channel_member_resync_worker(p_worker text, p_old_agent text, p_actor text)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE w workers; org text; ch text;
BEGIN
  SELECT * INTO w FROM workers WHERE id = p_worker;
  IF NOT FOUND OR w.name IS NULL OR w.retired_at IS NOT NULL THEN RETURN; END IF;
  org := channel_member_org_of_app(w.app_id);
  FOR ch IN
    SELECT DISTINCT e.channel_id FROM register_entries e
      WHERE e.deleted_at IS NULL AND (e.app_id = w.app_id OR (org IS NOT NULL AND e.organization_id = org))
        AND (e.attendee_worker_id = w.id OR e.attendee_agent_id = w.agent_id
             OR (e.attendee_worker_id IS NULL AND e.attendee_agent_id IS NULL))
      ORDER BY e.channel_id
  LOOP
    IF NOT EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = ch AND m.worker_id = p_worker AND m.removed_at IS NULL AND m.active) THEN
      -- The read-state backup (dual-written until C8) starts at the head too; the C3a trigger carries it to the member row as a left row,
      -- which channel_member_add below brings back.
      PERFORM 1 FROM channels c WHERE c.id = ch FOR UPDATE;
      INSERT INTO channel_read_states (id, worker_id, channel_id, last_seen_seq, channel_incarnation, updated_at)
        SELECT gen_random_uuid()::text, p_worker, c.id, c.last_seq, c.incarnation, (now() AT TIME ZONE 'UTC')
          FROM channels c WHERE c.id = ch AND c.deleted_at IS NULL
        ON CONFLICT (worker_id, channel_id) WHERE worker_id IS NOT NULL DO NOTHING;
    END IF;
    PERFORM channel_member_from_rules(p_worker, ch, true, NULL, p_actor);
  END LOOP;
  FOR ch IN
    SELECT DISTINCT e.channel_id FROM register_entries e
      WHERE e.deleted_at IS NULL AND e.attendee_agent_id = p_old_agent AND e.attendee_worker_id IS NULL
        AND (e.app_id = w.app_id OR (org IS NOT NULL AND e.organization_id = org))
      ORDER BY e.channel_id
  LOOP
    PERFORM channel_member_after_rule_change(p_worker, ch, p_actor, NULL);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION channel_member_register_trigger_8887()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE actor text; settings text;
BEGIN
  actor := CASE WHEN TG_OP = 'DELETE' THEN COALESCE(OLD.deleted_by, OLD.updated_by, OLD.created_by)
                ELSE COALESCE(NEW.deleted_by, NEW.updated_by, NEW.created_by) END;
  -- A write sets the covered members' notify and can_post only when it is a new rule or changes the rule's own settings or reach (its
  -- role, mention-only flag, attendee, owner or Channel), and then only where it is the winning rule for the Worker: a description edit, or
  -- another rule's write, leaves what a person set alone. `settings` is that rule's id, or NULL.
  settings := CASE WHEN TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND (
    NEW.role IS DISTINCT FROM OLD.role OR NEW.mention_only IS DISTINCT FROM OLD.mention_only
    OR NEW.attendee_worker_id IS DISTINCT FROM OLD.attendee_worker_id OR NEW.attendee_agent_id IS DISTINCT FROM OLD.attendee_agent_id
    OR NEW.app_id IS DISTINCT FROM OLD.app_id OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.channel_id IS DISTINCT FROM OLD.channel_id)) THEN NEW.id END;
  -- The Workers the rule covered before the write (a changed or removed rule) and after it are each decided again from the live rules.
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM channel_member_after_rule_change(c.wid, OLD.channel_id, actor, NULL)
      FROM (SELECT wid FROM channel_member_rule_workers(OLD) AS wid ORDER BY wid) c;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM channel_member_after_rule_change(c.wid, NEW.channel_id, actor, settings)
      FROM (SELECT wid FROM channel_member_rule_workers(NEW) AS wid ORDER BY wid) c;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS channel_member_register_8887 ON "register_entries";
CREATE TRIGGER channel_member_register_8887 AFTER INSERT OR UPDATE OR DELETE ON "register_entries"
  FOR EACH ROW EXECUTE FUNCTION channel_member_register_trigger_8887();

-- Data step 1: a row a mark made is not a membership.
UPDATE channel_members SET removed_at = updated_at
  WHERE user_id IS NULL AND active = false AND can_post = false AND notify = 'NONE' AND added_by IS NULL AND removed_at IS NULL;

-- Data step 2: the rules, expanded once. Marks are kept as they are; a Worker that never read the Channel starts at 0 (what it was
-- before: no position). Names, retired Workers and deleted Apps are skipped by `channel_member_rule_workers`.
SELECT channel_member_from_rules(p.worker_id, p.channel_id, false, NULL, NULL)
FROM (SELECT DISTINCT wid AS worker_id, e.channel_id
        FROM register_entries e, LATERAL channel_member_rule_workers(e) AS wid
       WHERE e.deleted_at IS NULL) p
ORDER BY p.channel_id, p.worker_id;
