-- #8887 (#6382 C3b) dry run, READ-ONLY: what migration 20261228180000_channel_member_register would do. Counts only; no content.
-- Run by the ops runner under a mode A production preflight, never by the author. Expected in production (plan 5.6, Hugo's receipt):
-- about 194 live rules (none organization-owned, none for everyone), about 200 mark-made rows (C3a), about 400 member rows at most.
WITH live AS (SELECT * FROM register_entries WHERE deleted_at IS NULL),
pairs AS (
  SELECT DISTINCT wid AS worker_id, e.channel_id FROM live e, LATERAL channel_member_rule_workers(e) AS wid
)
SELECT 'live rules: app-owned / organization-owned / everyone' AS metric,
       count(*) FILTER (WHERE app_id IS NOT NULL) AS a, count(*) FILTER (WHERE organization_id IS NOT NULL) AS b,
       count(*) FILTER (WHERE attendee_worker_id IS NULL AND attendee_agent_id IS NULL) AS c FROM live
UNION ALL
SELECT 'live rules: Worker / Agent attendee / mention-only / POST role',
       count(*) FILTER (WHERE attendee_worker_id IS NOT NULL), count(*) FILTER (WHERE attendee_agent_id IS NOT NULL),
       count(*) FILTER (WHERE mention_only OR role = 'POST') FROM live
UNION ALL
SELECT 'worker/channel pairs the rules cover now: total / on a deleted channel / already an active member',
       (SELECT count(*) FROM pairs),
       (SELECT count(*) FROM pairs p JOIN channels c ON c.id = p.channel_id WHERE c.deleted_at IS NOT NULL),
       (SELECT count(*) FROM pairs p JOIN channel_members m ON m.worker_id = p.worker_id AND m.channel_id = p.channel_id AND m.removed_at IS NULL AND m.active)
UNION ALL
SELECT 'pairs that would be a new row / a brought-back left row',
       (SELECT count(*) FROM pairs p WHERE NOT EXISTS (SELECT 1 FROM channel_members m WHERE m.worker_id = p.worker_id AND m.channel_id = p.channel_id)),
       (SELECT count(*) FROM pairs p JOIN channel_members m ON m.worker_id = p.worker_id AND m.channel_id = p.channel_id WHERE m.removed_at IS NOT NULL OR NOT m.active), 0
UNION ALL
SELECT 'mark-made rows turned into left rows (C3a shape: inactive, cannot post, notify NONE, no adder, not removed)',
       count(*), 0, 0 FROM channel_members
 WHERE user_id IS NULL AND active = false AND can_post = false AND notify = 'NONE' AND added_by IS NULL AND removed_at IS NULL
UNION ALL
SELECT 'workers a rule names that are skipped: nameless / retired / in a deleted App',
       count(*) FILTER (WHERE w.name IS NULL), count(*) FILTER (WHERE w.retired_at IS NOT NULL), count(*) FILTER (WHERE a.deleted_at IS NOT NULL)
  FROM workers w JOIN apps a ON a.id = w.app_id
 WHERE EXISTS (SELECT 1 FROM live e WHERE e.attendee_worker_id = w.id OR ((e.app_id = w.app_id OR e.organization_id = a.organization_id)
        AND (e.attendee_agent_id = w.agent_id OR (e.attendee_worker_id IS NULL AND e.attendee_agent_id IS NULL))))
UNION ALL
SELECT 'channel_members rows now / functions of this migration present (expect 0 of 7)',
       (SELECT count(*) FROM channel_members),
       (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN
         ('channel_member_add', 'channel_member_rule_workers', 'channel_member_from_rules', 'channel_member_org_of_app', 'channel_member_after_rule_change', 'channel_member_resync_worker', 'channel_member_register_trigger_8887')), 0;
