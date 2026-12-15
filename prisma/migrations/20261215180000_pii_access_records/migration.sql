-- #6321: the personal-data access record per App: the managers' list, the named reviewers and the append-only record.
-- Three new tables and nothing else, so it cannot refuse on data (no HDPRF) and is expand-safe: an older build ignores them.

-- CreateTable
CREATE TABLE "app_pii_access_lists" (
    "app_id" TEXT NOT NULL,
    "entries" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_pii_access_lists_pkey" PRIMARY KEY ("app_id")
);

-- CreateTable
CREATE TABLE "app_security_reviewers" (
    "app_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_security_reviewers_pkey" PRIMARY KEY ("app_id","user_id")
);

-- CreateTable
CREATE TABLE "pii_access_records" (
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "worker_id" TEXT,
    "session_id" TEXT,
    "tool_name" TEXT,
    "harness" TEXT,
    "path" TEXT,
    "list_revision" INTEGER,
    "missed_count" INTEGER,
    "gap_first_at" TIMESTAMP(3),
    "gap_last_at" TIMESTAMP(3),
    "settings" JSONB,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'::text),
    "seq" BIGSERIAL NOT NULL,

    CONSTRAINT "pii_access_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "app_security_reviewers_user_id_idx" ON "app_security_reviewers"("user_id");

-- CreateIndex
CREATE INDEX "pii_access_records_app_recorded_idx" ON "pii_access_records"("app_id", "recorded_at", "seq");

-- CreateIndex
CREATE INDEX "pii_access_records_recorded_idx" ON "pii_access_records"("recorded_at");

-- AddForeignKey
ALTER TABLE "app_pii_access_lists" ADD CONSTRAINT "app_pii_access_lists_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_security_reviewers" ADD CONSTRAINT "app_security_reviewers_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_security_reviewers" ADD CONSTRAINT "app_security_reviewers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- #6321: the personal-data access record: its row shapes, its append-only guard and its 13-month retention.
-- Prisma cannot model any of these. One source; migration 20261215180000_pii_access_records ends with it verbatim
-- (pinned by src/modules/platform/lib/piiAccess/piiAccessDatabase6321.test.ts). After worker-reference-invariants.sql,
-- whose fence function it uses.

-- Each kind holds its own fields and no other. One actor: a worker (with its session) or a person, never both, never none.
ALTER TABLE pii_access_records DROP CONSTRAINT IF EXISTS chk_pii_access_actor;
ALTER TABLE pii_access_records ADD CONSTRAINT chk_pii_access_actor
  CHECK (num_nonnulls(worker_id, actor_user_id) = 1 AND (worker_id IS NULL) = (session_id IS NULL));
ALTER TABLE pii_access_records DROP CONSTRAINT IF EXISTS chk_pii_access_shape;
ALTER TABLE pii_access_records ADD CONSTRAINT chk_pii_access_shape CHECK (
  (kind = 'ACCESS' AND num_nonnulls(tool_name, harness, list_revision) = 3
    AND num_nonnulls(missed_count, gap_first_at, gap_last_at, settings) = 0)
  OR (kind = 'GAP' AND num_nonnulls(missed_count, gap_first_at, gap_last_at) = 3
    AND missed_count >= 1 AND gap_first_at <= gap_last_at
    AND num_nonnulls(tool_name, path, list_revision, settings) = 0)
  OR (kind = 'LIST_CHANGE' AND num_nonnulls(list_revision, settings) = 2
    AND num_nonnulls(tool_name, harness, path, missed_count, gap_first_at, gap_last_at) = 0)
  OR (kind = 'REVIEWERS_CHANGE' AND settings IS NOT NULL
    AND num_nonnulls(tool_name, harness, path, list_revision, missed_count, gap_first_at, gap_last_at) = 0)
);
ALTER TABLE pii_access_records DROP CONSTRAINT IF EXISTS chk_pii_access_bounds;
ALTER TABLE pii_access_records ADD CONSTRAINT chk_pii_access_bounds CHECK (
  (tool_name IS NULL OR char_length(tool_name) BETWEEN 1 AND 128)
  AND (harness IS NULL OR char_length(harness) BETWEEN 1 AND 32)
  AND (path IS NULL OR char_length(path) BETWEEN 1 AND 1024)
  AND (session_id IS NULL OR char_length(session_id) BETWEEN 1 AND 64)
);

-- Append-only. An update is never allowed. A delete is allowed only for a row more than 13 months old by the database
-- clock, which is what the hourly sweep deletes; it runs as the serve role, so this trigger is what protects a young row.
CREATE OR REPLACE FUNCTION hadron_pii_access_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.recorded_at < (clock_timestamp() AT TIME ZONE 'UTC') - interval '13 months' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Personal-data access records are append-only and kept for 13 months' USING ERRCODE = '23514';
END $$;
DROP TRIGGER IF EXISTS pii_access_append_only ON pii_access_records;
CREATE TRIGGER pii_access_append_only BEFORE UPDATE OR DELETE ON pii_access_records
FOR EACH ROW EXECUTE FUNCTION hadron_pii_access_guard();

-- #1162: the worker and session ids are typed references, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "pii_access_records";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "pii_access_records"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id', 's:$.session_id');
