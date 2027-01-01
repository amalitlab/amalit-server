-- #6243: each new nullable column must be absent before the migration adds it.
SELECT count(*) AS existing_rejection_columns
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'agent_tasks'
  AND column_name IN ('rejection_reason_code', 'rejection_reason_text', 'rejected_at');

-- A pre-existing constraint with this name would be replaced by the migration.
SELECT count(*) AS existing_rejection_constraints
FROM pg_catalog.pg_constraint c
JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public' AND t.relname = 'agent_tasks' AND c.conname = 'chk_agent_tasks_rejection';
