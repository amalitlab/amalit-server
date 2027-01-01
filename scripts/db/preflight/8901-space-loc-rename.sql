-- hadron-server#8901: read-only production preflight for the rename of the stored node locs that hold white space
-- (scripts/db/rename-space-locs-8901.ts). Run as one psql file; the transaction is READ ONLY, so any write fails.
-- Reads ids, memory URNs, locs and counts; never node content, data or a pin's value (only whether one cites an
-- old address). The white-space class is JavaScript's \s, the script's WHITESPACE_SQL (pinned by its test).
--
-- Result sets, in order:
--   1. rows        every live node in a live memory whose loc holds white space (the run's rows), with its new loc,
--                  depth, live and soft-deleted descendants, edges in and out, derived edges, and its stop reason;
--   2. soft_deleted the soft-deleted nodes and memories that hold white space (left untouched, #8901 condition 3),
--                  and whether one sits under a renamed node's old loc;
--   3. references  every stored reference to a renamed node: table, row id, column, the node it names, and what the
--                  run does with it (rewrite, follows-by-id, report, STOP);
--   4. summary     the counts the receipt's "before" shows.
BEGIN TRANSACTION READ ONLY;

-- 1. rows
WITH spaced AS (
  SELECT n.id, n.memory_id, m.urn AS memory_urn, n.loc,
         regexp_replace(n.loc, '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', '', 'g') AS new_loc
  FROM nodes n JOIN memories m ON m.id = n.memory_id
  WHERE n.deleted_at IS NULL AND m.deleted_at IS NULL
    AND n.loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
)
SELECT s.id AS node_id, s.memory_id, s.memory_urn, s.loc, s.new_loc,
       array_length(string_to_array(s.loc, ':'), 1) AS depth,
       (SELECT count(*) FROM nodes d WHERE d.memory_id = s.memory_id AND starts_with(d.loc, s.loc || ':') AND d.deleted_at IS NULL) AS live_descendants,
       (SELECT count(*) FROM nodes d WHERE d.memory_id = s.memory_id AND starts_with(d.loc, s.loc || ':') AND d.deleted_at IS NOT NULL) AS deleted_descendants,
       (SELECT count(*) FROM edges e WHERE e.source_id = s.id OR e.target_id = s.id) AS edges,
       (SELECT count(*) FROM edges e WHERE (e.source_id = s.id OR e.target_id = s.id) AND NOT e.loc_authored) AS derived_edges,
       CASE
         WHEN EXISTS (SELECT 1 FROM nodes o WHERE o.memory_id = s.memory_id AND o.loc = s.new_loc AND o.id NOT IN (SELECT id FROM spaced))
           THEN 'STOP: occupied by ' || (SELECT CASE WHEN o.deleted_at IS NULL THEN 'live ' ELSE 'soft-deleted ' END || o.id
                                         FROM nodes o WHERE o.memory_id = s.memory_id AND o.loc = s.new_loc)
         WHEN (SELECT count(*) FROM spaced t WHERE t.memory_id = s.memory_id AND t.new_loc = s.new_loc) > 1
           THEN 'STOP: duplicate target'
         WHEN s.new_loc !~ '^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?(:[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?)*$'
           OR length(s.new_loc) > 512
           OR EXISTS (SELECT 1 FROM unnest(string_to_array(s.new_loc, ':')) a WHERE length(a) > 64)
           THEN 'STOP: new loc is not a valid loc'
         WHEN EXISTS (SELECT 1 FROM channels c WHERE c.memory_id = s.memory_id AND c.deleted_at IS NULL
                        AND (c.loc = s.loc OR starts_with(c.loc, s.loc || ':') OR starts_with(s.loc, c.loc || ':')))
           THEN 'STOP: a Channel''s protected loc'
         ELSE 'ok'
       END AS stop
FROM spaced s
ORDER BY s.memory_id, s.loc;

-- 2. soft_deleted
SELECT 'node' AS kind, n.id, n.memory_id, n.loc AS address,
       EXISTS (SELECT 1 FROM nodes p JOIN memories pm ON pm.id = p.memory_id
               WHERE p.memory_id = n.memory_id AND p.deleted_at IS NULL AND pm.deleted_at IS NULL
                 AND p.loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
                 AND starts_with(n.loc, p.loc || ':')) AS under_a_renamed_node
FROM nodes n
WHERE n.deleted_at IS NOT NULL AND n.loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
UNION ALL
SELECT 'memory', m.id, NULL, m.urn, false FROM memories m
WHERE m.deleted_at IS NOT NULL AND m.urn ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
UNION ALL
SELECT 'node in a soft-deleted memory', n.id, n.memory_id, n.loc, false FROM nodes n JOIN memories m ON m.id = n.memory_id
WHERE n.deleted_at IS NULL AND m.deleted_at IS NOT NULL
  AND n.loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
ORDER BY 1, 3, 4;

-- 3. references
WITH spaced AS (
  SELECT n.id, n.memory_id, m.urn || ':' || n.loc AS address, n.loc
  FROM nodes n JOIN memories m ON m.id = n.memory_id
  WHERE n.deleted_at IS NULL AND m.deleted_at IS NULL
    AND n.loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
),
-- An entry URN in any spelling the server reads, reduced to "<memory urn>:<loc>" (the script's entryAddress).
entries AS (
  SELECT 'agent_schedules' AS tbl, id::text AS id, entry_node_urn AS urn, entry_node_id FROM agent_schedules
  UNION ALL SELECT 'agent_webhooks', id::text, entry_node_urn, entry_node_id FROM agent_webhooks
  UNION ALL SELECT 'webfetch_poll_bindings', job_id::text, entry_node_urn, NULL FROM webfetch_poll_bindings
  UNION ALL SELECT 'app_runs', id::text, entry_node_urn, NULL FROM app_runs
),
refs AS (
  SELECT e.tbl, e.id, 'entry_node_urn' AS col, s.id AS node_id,
         CASE e.tbl
           WHEN 'webfetch_poll_bindings' THEN 'rewrite entry_node_urn'
           WHEN 'app_runs' THEN 'report'
           ELSE CASE WHEN e.entry_node_id IS NULL THEN 'rewrite: stamp entry_node_id' ELSE 'follows by id' END
         END AS action
  FROM entries e
  JOIN spaced s ON lower(replace(regexp_replace(e.urn, '^[A-Za-z][A-Za-z0-9+.-]*:node:', '', 'i'), '::', ':')) = lower(s.address)
  UNION ALL
  SELECT 'app_runs', r.id::text, 'cur_node_urn', s.id, 'report' FROM app_runs r
  JOIN spaced s ON lower(replace(regexp_replace(r.cur_node_urn, '^[A-Za-z][A-Za-z0-9+.-]*:node:', '', 'i'), '::', ':')) = lower(s.address)
  UNION ALL
  SELECT 'agents', a.id, 'published_revision_loc', s.id, 'rewrite' FROM agents a
  JOIN spaced s ON s.memory_id = a.system_memory_id AND s.loc = a.published_revision_loc
  UNION ALL
  SELECT t.tbl, t.id, t.col, s.id, 'follows by id' FROM (
    SELECT 'agents' AS tbl, id::text AS id, 'boot_prompt_urn' AS col, boot_prompt_node_id AS node_id FROM agents
    UNION ALL SELECT 'app_agents', app_id || '/' || agent_id, 'boot_prompt_urn', boot_prompt_node_id FROM app_agents
    UNION ALL SELECT 'app_agent_customizations', app_id || '/' || agent_id, 'boot_prompt_urn', boot_prompt_node_id FROM app_agent_customizations
    UNION ALL SELECT 'workers', id::text, 'boot_prompt_urn', boot_prompt_node_id FROM workers
  ) t JOIN spaced s ON s.id = t.node_id
  UNION ALL
  SELECT 'usage_events', u.id::text, 'node_loc', s.id, 'report' FROM usage_events u JOIN spaced s ON s.memory_id = u.memory_id AND s.loc = u.node_loc
  UNION ALL
  SELECT 'usage_node_read_days', u.id::text, 'node_loc', s.id, 'report' FROM usage_node_read_days u JOIN spaced s ON s.memory_id = u.memory_id AND s.loc = u.node_loc
  UNION ALL
  SELECT 'node_edge_removals', r.id, 'target_loc', s.id, 'report' FROM node_edge_removals r JOIN spaced s ON s.memory_id = r.target_memory_id AND s.loc = r.target_loc
  UNION ALL
  SELECT 'git_mirror_obligations', g.memory_id || '/' || g.node_id || '/' || g.kind::text || '/' || g.branch, 'remove_loc', s.id, 'report'
  FROM git_mirror_obligations g JOIN spaced s ON s.memory_id = g.memory_id AND s.loc = g.remove_loc
  UNION ALL
  SELECT 'include_references', r.id, 'target_loc', s.id, 'STOP' FROM include_references r JOIN spaced s ON s.memory_id = r.target_memory_id AND s.loc = r.target_loc
  UNION ALL
  SELECT 'include_source_coverage', c.id, 'source_loc', s.id, 'STOP' FROM include_source_coverage c JOIN spaced s ON s.memory_id = c.source_memory_id AND s.loc = c.source_loc
  UNION ALL
  -- A citation may spell the address with single or doubled colons (`root::slug::loc`), in any case; both stop.
  SELECT DISTINCT 'nodes', n.id, 'content', s.id, 'STOP' FROM nodes n JOIN spaced s
    ON strpos(lower(n.content), lower(s.address)) > 0 OR strpos(lower(n.data::text), lower(s.address)) > 0
    OR strpos(lower(n.content), lower(replace(s.address, ':', '::'))) > 0 OR strpos(lower(n.data::text), lower(replace(s.address, ':', '::'))) > 0
  WHERE n.deleted_at IS NULL
  UNION ALL
  SELECT 'agent_schedules', p.id, 'automation_pin', s.id, 'STOP' FROM agent_schedules p JOIN spaced s
    ON strpos(lower(p.automation_pin::text), lower(s.address)) > 0 OR strpos(lower(p.automation_pin::text), lower(replace(s.address, ':', '::'))) > 0
  UNION ALL
  SELECT 'agent_webhooks', p.id, 'automation_pin', s.id, 'STOP' FROM agent_webhooks p JOIN spaced s
    ON strpos(lower(p.automation_pin::text), lower(s.address)) > 0 OR strpos(lower(p.automation_pin::text), lower(replace(s.address, ':', '::'))) > 0
)
SELECT tbl AS "table", id, col AS "column", node_id, action FROM refs ORDER BY 1, 2, 3, 4;

-- 4. summary
SELECT
  (SELECT count(*) FROM nodes n JOIN memories m ON m.id = n.memory_id WHERE n.deleted_at IS NULL AND m.deleted_at IS NULL
     AND n.loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') AS live_spaced_nodes,
  (SELECT count(*) FROM nodes WHERE deleted_at IS NOT NULL
     AND loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') AS soft_deleted_spaced_nodes,
  (SELECT count(*) FROM memories WHERE deleted_at IS NOT NULL
     AND urn ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') AS soft_deleted_spaced_memories,
  (SELECT count(*) FROM edges WHERE loc ~ '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]') AS spaced_edge_locs,
  (SELECT count(*) FROM urn_aliases WHERE entity_type = 'NODE') AS node_aliases,
  (SELECT count(*) FROM urn_aliases WHERE entity_type = 'EDGE') AS edge_aliases;

ROLLBACK;
