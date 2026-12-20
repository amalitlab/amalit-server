-- #1077: the names a worker has had, so that a name given up by a rename stays taken in its App.
-- One new table, two triggers on "workers" and a backfill from it. The backfill cannot refuse on data: workers_app_name_uniq
-- already holds the same uniqueness on the same rows (no HDPRF). Expand-safe: an older build never reads the table, and the
-- triggers record the names it writes.

-- CreateTable
CREATE TABLE "worker_names" (
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "worker_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "worker_names_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "worker_names_worker_id_app_id_idx" ON "worker_names"("worker_id", "app_id");

-- AddForeignKey
ALTER TABLE "worker_names" ADD CONSTRAINT "worker_names_worker_id_app_id_fkey" FOREIGN KEY ("worker_id", "app_id") REFERENCES "workers"("id", "app_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- #1077 / hrn:node:hadronmemory.com:specs:cor:agt:020:02: every name a worker has had stays bound to it. One source, shared verbatim
-- with migration 20261215210000_worker_names (pinned by src/modules/platform/lib/workerNameRecord1077.test.ts).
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
FOR EACH ROW EXECUTE FUNCTION hadron_record_worker_name();
DROP TRIGGER IF EXISTS worker_name_record_update ON workers;
CREATE TRIGGER worker_name_record_update AFTER UPDATE OF name ON workers
FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name) EXECUTE FUNCTION hadron_record_worker_name();

-- The workers that exist already. It cannot refuse: `workers_app_name_uniq` holds the same rule on the same rows. The
-- triggers above are in place first, so no name written meanwhile is missed; a second run inserts nothing.
INSERT INTO worker_names (id, app_id, worker_id, name, created_at)
SELECT replace(gen_random_uuid()::text, '-', ''), w.app_id, w.id, w.name, w.created_at FROM workers w
ON CONFLICT (app_id, lower(name)) DO NOTHING;

-- #1162: the worker id is a typed reference, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "worker_names";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "worker_names"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');
