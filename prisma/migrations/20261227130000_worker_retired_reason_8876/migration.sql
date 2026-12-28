-- #8876 (#6382 W3, D-2026-12-11-005; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge
-- sections 4.1 and 4.2, approved by Holger, QAFZ): why a Worker was retired, and the stranded mark.
--   workers.retired_reason  "WorkerRetiredReason" MANUAL | UNINSTALL | AGENT_DELETED, NULL while not retired; a CHECK that it
--                           is set exactly when retired_at is. Existing retired rows read MANUAL (only retireWorker retires
--                           today), so a reinstall keeps them retired (QAGK = a).
--   workers.stranded_at     TIMESTAMP NULL: set on a non-retired Worker whose pair lost its last witness through an import's
--                           removal (QAGL = b: the Worker is left alone, not retired); cleared when a witness returns.
-- Then worker-retirement-invariants.sql verbatim (the backfill, the expand-safety default and the CHECK).
--
-- expand: the previous image runs against this schema. It never reads the new columns; its only retire (retireWorker) writes
-- retired_at alone, which the BEFORE trigger answers with MANUAL, so the CHECK holds for it. Both columns are nullable with no
-- default (no table rewrite); the backfill and the CHECK's validation scan workers once. Nothing refuses on data.
--
-- HDPRF refusal (#3770): only while `workers` is busy (lock_timeout 10s); boot then marks this migration rolled back and
-- serves the schema that exists, and the next boot retries (#6834).
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  LOCK TABLE "workers" IN ACCESS EXCLUSIVE MODE;
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'refusing the Worker retired-reason expand (#8876): workers is busy (%)', SQLSTATE
      USING ERRCODE = 'HDPRF',
            HINT = 'The next boot retries (#6834); nothing was applied.';
END $$;

DO $$
BEGIN
  CREATE TYPE "WorkerRetiredReason" AS ENUM ('MANUAL', 'UNINSTALL', 'AGENT_DELETED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "workers" ADD COLUMN IF NOT EXISTS "retired_reason" "WorkerRetiredReason";
ALTER TABLE "workers" ADD COLUMN IF NOT EXISTS "stranded_at" TIMESTAMP(3);

-- #8876 (#6382 W3): a retired Worker records why (workers.retired_reason), and only a retired one does. One source, shared
-- verbatim with the latest migration that applies it, 20261227130000_worker_retired_reason_8876 (pinned by
-- src/modules/platform/api/graphql/schema/resolvers.installWorkers8876.test.ts).
--
-- The reasons: MANUAL (a person retired it, `retireWorker`), UNINSTALL (the platform retired it when its Agent left the App;
-- the only reason a reinstall revives, QAGK = a), AGENT_DELETED (its Agent was deleted; written from W5).
--
-- Workers retired before this column existed were all retired by `retireWorker` (the only writer of retired_at), so they read
-- MANUAL, and a reinstall keeps them retired.
UPDATE workers SET retired_reason = 'MANUAL' WHERE retired_at IS NOT NULL AND retired_reason IS NULL;

-- Expand-safety: the previous image retires through `retireWorker` and writes retired_at alone. Its retirement is a person's,
-- so the row reads MANUAL. This fills only a reason left out when retired_at is set; it never changes a reason that was
-- written, and it never clears one, so a writer that revives a Worker without clearing its reason fails the CHECK below.
-- Removed with the Worker contract slice, once no image writes retired_at alone.
CREATE OR REPLACE FUNCTION hadron_worker_retired_reason_default() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.retired_at IS NOT NULL AND NEW.retired_reason IS NULL THEN
    NEW.retired_reason := 'MANUAL';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS worker_retired_reason_default ON workers;
CREATE TRIGGER worker_retired_reason_default BEFORE INSERT OR UPDATE OF retired_at ON workers
FOR EACH ROW EXECUTE FUNCTION hadron_worker_retired_reason_default();

-- The reason is set exactly when retired_at is (plan section 4.1).
ALTER TABLE workers DROP CONSTRAINT IF EXISTS chk_workers_retired_reason;
ALTER TABLE workers ADD CONSTRAINT chk_workers_retired_reason CHECK ((retired_at IS NULL) = (retired_reason IS NULL));
