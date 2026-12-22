-- #7866 (cor:agt:070:07; QVZ answered, Holger, 2026-12-21): the central recorder at the request settle records a root field the
-- response answered and no door recorded as `call`: never counted, never refused, no operation. Expand-safe: it only WIDENS the two
-- CHECKs (one more allowed action, one rule for it); every existing row still passes, and the previous image writes none of the
-- new value. Nothing here can refuse on existing rows. As in 20261220120000_host_key_use_actions, each ADD CONSTRAINT validates by one
-- scan of host_key_uses; DROP and ADD run in this one migration transaction, so no write sees the table without its CHECK. Taking
-- this migration back later would fail while `call` rows exist. The CHECKs as prisma/host-operation-invariants.sql has them.
ALTER TABLE host_key_uses DROP CONSTRAINT IF EXISTS chk_host_key_uses_shape;
ALTER TABLE host_key_uses ADD CONSTRAINT chk_host_key_uses_shape CHECK (
  -- #6234: a row of several actions (one GraphQL request, QEG-QEJ) is judged by chk_host_key_uses_actions instead.
  COALESCE(cardinality(actions), 1) > 1 OR (
  action IN ('register', 'collect', 'report', 'availability', 'read', 'session', 'issue', 'deliver', 'stop', 'reset', 'terminal', 'checkpoint', 'sweep', 'wake_ack', 'task_write', 'signing', 'app_write', 'mcp', 'call') AND
  -- #5810: a task write is recorded only when it is REFUSED (no host key is admitted at those doors), so it carries a code and no count.
  (action <> 'task_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND
  -- #5815: a signing use (a request or withdrawal of a node, grant or selection signature), admitted or refused, is never counted.
  (action <> 'signing' OR count IS NULL) AND
  -- #5817: an App write is recorded only when it is REFUSED too (updateApp admits no key), so it carries a code and no count.
  (action <> 'app_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND
  -- #5814: an MCP tool call by an App key, answered or refused, is never counted (a tool's answer has no uniform row count).
  (action <> 'mcp' OR count IS NULL) AND
  -- #7866: an answered root field no door recorded (the central recorder at the request settle) is never counted and never refused.
  (action <> 'call' OR (count IS NULL AND refused_code IS NULL)) AND
  host_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND
  (count IS NULL OR count >= 0) AND
  -- A refused report may name no operation it could see; an accepted one always names its own. #2162: so does a
  -- context-reset protocol step (`reset`).
  (CASE WHEN refused_code IS NULL THEN (action IN ('report', 'reset', 'checkpoint')) = (operation_id IS NOT NULL)
        ELSE (operation_id IS NULL OR action IN ('report', 'reset', 'checkpoint')) AND refused_code ~ '^[A-Z][A-Z0-9_]{0,63}$' END)
));

-- #6234 (cor:agt:070:07; Holger, 2026-12-08, QEG-QEJ, all A): one GraphQL request is one use. Its row lists every
-- distinct action the request took, first use first, and `action` is the first; it sums the counts (so a read's count may
-- sit beside a refused task_write) and carries the first refusal code. It lists every operation its root fields named,
-- and `operation_id` is the first (Peter, team chat #193317). The per-action rules above judge a row of one action; a row
-- of several keeps the closed action set, the host grammar, a count of at least 0, the refusal grammar, and an operation
-- only beside an action that names one. A row with no list (written before #6234, or outside a GraphQL request) reads as
-- its one `action` and its one `operation_id`.
CREATE OR REPLACE FUNCTION host_key_use_list_ok(list text[], head text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT array_ndims(list) = 1 AND cardinality(list) >= 1 AND list[1] IS NOT DISTINCT FROM head
    AND array_position(list, NULL) IS NULL
    AND (SELECT count(*) = count(DISTINCT x) FROM unnest(list) AS x)
$$;

ALTER TABLE host_key_uses DROP CONSTRAINT IF EXISTS chk_host_key_uses_actions;
ALTER TABLE host_key_uses ADD CONSTRAINT chk_host_key_uses_actions CHECK (
  (operation_ids IS NULL OR host_key_use_list_ok(operation_ids, operation_id)) AND
  (actions IS NULL OR (
    host_key_use_list_ok(actions, action) AND
    actions <@ ARRAY['register', 'collect', 'report', 'availability', 'read', 'session', 'issue', 'deliver', 'stop', 'reset', 'terminal', 'checkpoint', 'sweep', 'wake_ack', 'task_write', 'signing', 'app_write', 'mcp', 'call']::text[] AND
    (cardinality(actions) = 1 OR (
      host_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND
      (count IS NULL OR count >= 0) AND
      (refused_code IS NULL OR refused_code ~ '^[A-Z][A-Z0-9_]{0,63}$') AND
      (operation_id IS NULL OR actions && ARRAY['report', 'reset', 'checkpoint']::text[])
    ))
  ))
);
