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
