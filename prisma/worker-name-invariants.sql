-- #1077 / hrn:node:hadronmemory.com:specs:cor:agt:020:02: every name a worker has had stays bound to it. One source, shared verbatim
-- with the latest migration that applies it, 20261226200000_worker_schema_expand_8827 (pinned by
-- src/modules/platform/lib/workerNameRecord1077.test.ts). #8827 (#6382 W1): a Worker may have no name; a NULL name is no
-- name to record, so both triggers and the backfill skip it.
-- After worker-reference-invariants.sql, whose fence function the last trigger uses.

-- The refusal for a former name is this constraint, as `workers_app_name_uniq` is the one for a current name: same scope
-- (the App), same folding (the database's lower()), and not filtered on retirement.
CREATE UNIQUE INDEX IF NOT EXISTS worker_names_app_name_uniq ON worker_names (app_id, lower(name));

-- Record the name in the statement that sets it, whoever writes it (a cast, a rename, an older build, a script). A name
-- the worker already had is its own: keep the one row and its latest spelling. Any other worker's name is a plain unique
-- violation, which fails the writer's statement.
CREATE OR REPLACE FUNCTION hadron_record_worker_name() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE worker_names SET name = NEW.name
   WHERE app_id = NEW.app_id AND lower(name) = lower(NEW.name) AND worker_id = NEW.id;
  IF NOT FOUND THEN
    INSERT INTO worker_names (id, app_id, worker_id, name)
    VALUES (replace(gen_random_uuid()::text, '-', ''), NEW.app_id, NEW.id, NEW.name);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS worker_name_record_insert ON workers;
CREATE TRIGGER worker_name_record_insert AFTER INSERT ON workers
FOR EACH ROW WHEN (NEW.name IS NOT NULL) EXECUTE FUNCTION hadron_record_worker_name();
DROP TRIGGER IF EXISTS worker_name_record_update ON workers;
CREATE TRIGGER worker_name_record_update AFTER UPDATE OF name ON workers
FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name AND NEW.name IS NOT NULL) EXECUTE FUNCTION hadron_record_worker_name();

-- The workers that exist already. It cannot refuse: `workers_app_name_uniq` holds the same rule on the same rows. The
-- triggers above are in place first, so no name written meanwhile is missed; a second run inserts nothing.
INSERT INTO worker_names (id, app_id, worker_id, name, created_at)
SELECT replace(gen_random_uuid()::text, '-', ''), w.app_id, w.id, w.name, w.created_at FROM workers w WHERE w.name IS NOT NULL
ON CONFLICT (app_id, lower(name)) DO NOTHING;

-- #1162: the worker id is a typed reference, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "worker_names";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "worker_names"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');
