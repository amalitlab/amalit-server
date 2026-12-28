-- amalit-server#8886 (#6382 C3a): what migration 20261228120000_channel_member_marks does to the rows already there. READ-ONLY: it
-- selects and nothing else, so it can be posted and run as a mode A preflight. One row per read-state row that carries a mark:
--   worker_copy    a Worker's own row: copied to its member row (member_seq is what that row holds now, NULL = none yet)
--   agent_raises   an Agent-in-App cursor whose first non-retired Worker's member mark is lower (or none): the cursor's mark is copied up
--   agent_keeps    an Agent-in-App cursor at or below that Worker's own mark: nothing moves
--   agent_dropped  an Agent-in-App cursor whose Agent has no non-retired Worker in the App: not copied (for Holger, plan 5.6)
-- Ordered so the same data prints the same lines.
WITH agent_target AS (
  SELECT DISTINCT ON (rs.id) rs.id AS read_state_id, w.id AS worker_id
  FROM channel_read_states rs
  LEFT JOIN workers w ON w.agent_id = rs.agent_id AND w.app_id = rs.app_id AND w.retired_at IS NULL
  WHERE rs.worker_id IS NULL
  ORDER BY rs.id, w.created_at, w.id
)
SELECT
  CASE
    WHEN rs.worker_id IS NOT NULL THEN 'worker_copy'
    WHEN t.worker_id IS NULL THEN 'agent_dropped'
    WHEN cm.last_seen_seq IS NULL OR cm.last_seen_seq < rs.last_seen_seq THEN 'agent_raises'
    ELSE 'agent_keeps'
  END AS kind,
  rs.channel_id, rs.agent_id, rs.app_id, COALESCE(rs.worker_id, t.worker_id) AS worker_id,
  rs.last_seen_seq, cm.last_seen_seq AS member_seq
FROM channel_read_states rs
LEFT JOIN agent_target t ON t.read_state_id = rs.id
LEFT JOIN channel_members cm ON cm.channel_id = rs.channel_id AND cm.worker_id = COALESCE(rs.worker_id, t.worker_id)
ORDER BY kind, rs.channel_id, rs.agent_id NULLS FIRST, rs.worker_id NULLS FIRST;
