-- #8827 (#6382 W1, D-2026-12-11-005; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge
-- section 4.1, approved as question QAFZ on 2026-12-26): the Worker schema expand.
--   workers.name            NOT NULL dropped: a Worker may have no name (written from W3 on, not here).
--   workers.run_by          "WorkerRunner" HOST | PLATFORM, NOT NULL DEFAULT 'HOST': every existing row reads HOST.
--   workers.via_import_of_agent_id  TEXT NULL, no foreign key (a record, like retired_by).
--   apps.main_agent_id      TEXT NULL, FK agents(id) ON DELETE SET NULL, indexed (written from W2 on).
-- Then worker-name-invariants.sql verbatim, so the name-record triggers and backfill skip a NULL name.
--
-- expand: the previous image runs against this schema. It always writes a name and never reads the new columns; a
-- column with a constant default is added without a table rewrite (PostgreSQL 11+), and dropping NOT NULL scans
-- nothing. Nothing refuses on data.
--
-- HDPRF refusal (#3770): only while a table it locks is busy (lock_timeout 10s): `workers` and `apps` (altered),
-- `agents` (the new foreign key's target) and `worker_names` (the invariants file rebuilds its index and triggers). All four
-- are taken first, in one handled block, so a busy one refuses with HDPRF; boot then marks this migration rolled back and
-- serves the schema that exists, and the next boot retries (#6834).
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  LOCK TABLE "workers", "apps", "worker_names" IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE "agents" IN SHARE ROW EXCLUSIVE MODE;
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'refusing the Worker schema expand (#8827): a table is busy (%)', SQLSTATE
      USING ERRCODE = 'HDPRF',
            HINT = 'The next boot retries (#6834); nothing was applied.';
END $$;

DO $$
BEGIN
  CREATE TYPE "WorkerRunner" AS ENUM ('HOST', 'PLATFORM');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "workers" ALTER COLUMN "name" DROP NOT NULL;
ALTER TABLE "workers" ADD COLUMN IF NOT EXISTS "run_by" "WorkerRunner" NOT NULL DEFAULT 'HOST';
ALTER TABLE "workers" ADD COLUMN IF NOT EXISTS "via_import_of_agent_id" TEXT;

ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "main_agent_id" TEXT;
ALTER TABLE "apps" DROP CONSTRAINT IF EXISTS "apps_main_agent_id_fkey";
ALTER TABLE "apps" ADD CONSTRAINT "apps_main_agent_id_fkey" FOREIGN KEY ("main_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "apps_main_agent_id_idx" ON "apps"("main_agent_id");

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
