-- #7479 (items 1 and 11; #7468 review, SECURITY Bianca F2, BLIND Garland F13, F14): the CHECK on a row of several actions
-- also keeps two per-action rules the row of one action already had. A task or App write (recorded only when refused) names
-- a refusal code, and an accepted report, reset or checkpoint names its operation. The expression is the one
-- prisma/host-operation-invariants.sql has now (pinned by invariants.test.ts), added NOT VALID: the drop and add of a CHECK on
-- the append-only table must not scan it under ACCESS EXCLUSIVE. Only new rows are judged here; 20261222100100 validates
-- the old ones (SHARE UPDATE EXCLUSIVE: reads and writes go on while it scans), so a replay from empty and a push agree.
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
      (operation_id IS NULL OR actions && ARRAY['report', 'reset', 'checkpoint']::text[]) AND
      -- #7479 (item 1): the per-action rules a row of several must keep. A task write and an App write are recorded only when
      -- REFUSED (#5810, #5817), so a row naming one carries a code; an ACCEPTED report, reset or checkpoint always names its
      -- operation (#2162), so an accepted row naming one carries an operation.
      (refused_code IS NOT NULL OR NOT (actions && ARRAY['task_write', 'app_write']::text[])) AND
      (refused_code IS NOT NULL OR NOT (actions && ARRAY['report', 'reset', 'checkpoint']::text[]) OR operation_id IS NOT NULL)
    ))
  ))
) NOT VALID;
