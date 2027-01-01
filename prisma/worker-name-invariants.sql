-- #1077, #8884 (#6382 W10; QAFO = a, D-2026-12-11-005): `worker_names` is the history of the names each Worker has had,
-- not a reservation. A name is taken only while a live Worker holds it now (`workers_app_name_uniq`, partial on
-- `retired_at IS NULL`, post-push.sql); a former name leads to the Worker that took it last (`taken_at`) until another
-- takes it. One source, shared verbatim with the latest migration that applies it,
-- 20261227010000_worker_names_history_8884 (pinned by src/modules/platform/lib/workerNameRecord1077.test.ts). #8827
-- (#6382 W1): a Worker may have no name; a NULL name is no name to record, so both triggers and the backfill skip it.
-- After worker-reference-invariants.sql, whose fence function the last trigger uses.

-- #8884: the App-wide unique on a name is gone; one row per name per Worker stays, and the lookup reads the latest holder.
DROP INDEX IF EXISTS worker_names_app_name_uniq;
CREATE UNIQUE INDEX IF NOT EXISTS worker_names_worker_name_uniq ON worker_names (app_id, worker_id, lower(name));
CREATE INDEX IF NOT EXISTS worker_names_app_name_taken_idx ON worker_names (app_id, lower(name), taken_at DESC);

-- Record the name in the statement that sets it, whoever writes it (a cast, a rename, an older build, a script). A name
-- the worker already had is its own: keep the one row, its latest spelling, and when it took the name again.
-- clock_timestamp(), not the transaction's start: a rename that waited on the App's name lock takes the name when it
-- writes, after the transaction it waited for.
CREATE OR REPLACE FUNCTION hadron_record_worker_name() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE worker_names SET name = NEW.name, taken_at = clock_timestamp()
   WHERE app_id = NEW.app_id AND lower(name) = lower(NEW.name) AND worker_id = NEW.id;
  IF NOT FOUND THEN
    INSERT INTO worker_names (id, app_id, worker_id, name, taken_at)
    VALUES (replace(gen_random_uuid()::text, '-', ''), NEW.app_id, NEW.id, NEW.name, clock_timestamp());
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS worker_name_record_insert ON workers;
CREATE TRIGGER worker_name_record_insert AFTER INSERT ON workers
FOR EACH ROW WHEN (NEW.name IS NOT NULL) EXECUTE FUNCTION hadron_record_worker_name();
DROP TRIGGER IF EXISTS worker_name_record_update ON workers;
CREATE TRIGGER worker_name_record_update AFTER UPDATE OF name ON workers
FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name AND NEW.name IS NOT NULL) EXECUTE FUNCTION hadron_record_worker_name();

-- The workers that exist already: each current name with no row of its own. A second run inserts nothing.
INSERT INTO worker_names (id, app_id, worker_id, name, created_at, taken_at)
SELECT replace(gen_random_uuid()::text, '-', ''), w.app_id, w.id, w.name, w.created_at, w.created_at FROM workers w WHERE w.name IS NOT NULL
ON CONFLICT (app_id, worker_id, lower(name)) DO NOTHING;

-- #1162: the worker id is a typed reference, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "worker_names";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "worker_names"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');
