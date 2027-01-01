-- #8881 (#6382 W7, D-2026-12-11-005; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge
-- sections 3 (B4), 4.1, 4.2 and 4.5, approved by Holger, QAFZ): one boot-prompt pointer, on the Worker, with its source.
--   workers.boot_prompt_source  "BootPromptSource" OWN | APP, NULL exactly when the Worker has no pointer. Existing Worker pointers
--                               are a person's (OWN).
-- Then worker-boot-prompt-source-invariants.sql verbatim (the OWN backfill, the expand-safety default and the CHECK), then the
-- one-time copy of the installation pointers (plan 4.5): every non-retired Worker with no pointer of a pair whose install holds
-- one takes it, source APP. The install's pointer is the `app_agents` row's; for a derived install (no row), the customisation's
-- (`readInstallBootPrompt`). Production holds none (Hugo's counts, hadron-server#6382 issuecomment-8099890224: AppAgent 0,
-- customisation 0), so the copy is for other environments.
--
-- expand: the previous image runs against this schema. It never reads the new column; it writes a Worker's pointer pair alone,
-- which the BEFORE trigger answers (OWN on a set, also on a Worker that held the App's pointer; NULL on a clear), so the CHECK
-- holds for it and a person's pointer it writes is never overwritten by the next App-level write. The column is nullable with no
-- default (no table rewrite); the backfill, the copy and the CHECK's validation scan workers once. Nothing refuses on data.
--
-- HDPRF refusal (#3770): only while `workers` is busy (lock_timeout 10s); boot then marks this migration rolled back and serves
-- the schema that exists, and the next boot retries (#6834).
SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  LOCK TABLE "workers" IN ACCESS EXCLUSIVE MODE;
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'refusing the Worker boot-prompt source expand (#8881): workers is busy (%)', SQLSTATE
      USING ERRCODE = 'HDPRF',
            HINT = 'The next boot retries (#6834); nothing was applied.';
END $$;

DO $$
BEGIN
  CREATE TYPE "BootPromptSource" AS ENUM ('OWN', 'APP');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "workers" ADD COLUMN IF NOT EXISTS "boot_prompt_source" "BootPromptSource";

-- #8881 (#6382 W7): whose choice a Worker's boot-prompt pointer is (workers.boot_prompt_source), NULL exactly when the Worker
-- has no pointer. One source, shared verbatim with the latest migration that applies it, 20261228160000_worker_boot_prompt_source_8881
-- (pinned by src/modules/platform/api/graphql/schema/resolvers.bootPromptSource8881.test.ts).
--
-- OWN: a person set the pointer on this Worker; an App-level compile keeps it (QAFS = a). APP: the App-level pointer, written to
-- every non-retired Worker of the (App, Agent) pair whose source is not OWN.
--
-- Before this column every Worker pointer was a person's (`setWorkerBootPrompt` and the Worker compile were its only writers), so
-- an existing pointer reads OWN.
UPDATE workers SET boot_prompt_source = 'OWN' WHERE boot_prompt_node_id IS NOT NULL AND boot_prompt_source IS NULL;

-- Expand-safety: the previous image writes the pointer pair alone. It sets a Worker's pointer only for a person (OWN) and clears it
-- on `setWorkerBootPrompt(null)` and `changeWorkerAgent`. This fills OWN when a pointer is written with no source, and drops the
-- source when the pointer is cleared. A Worker that holds the App's pointer (APP) and gets a different pointer while its source is
-- left APP is a person's write too, unless the App-level writer marked its transaction (`hadron.boot_prompt_app_write` = 'on',
-- set only by src/modules/platform/lib/bootPrompt/appPointer.ts): then it reads OWN, so the next App-level write keeps it
-- (QAFS = a). Removed with the Worker contract slice, once no image writes the pointer without its source.
CREATE OR REPLACE FUNCTION hadron_worker_boot_prompt_source_default() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.boot_prompt_node_id IS NULL THEN
    NEW.boot_prompt_source := NULL;
  ELSIF NEW.boot_prompt_source IS NULL THEN
    NEW.boot_prompt_source := 'OWN';
  ELSIF TG_OP = 'UPDATE' AND NEW.boot_prompt_source = 'APP' AND OLD.boot_prompt_source = 'APP'
        AND NEW.boot_prompt_node_id IS DISTINCT FROM OLD.boot_prompt_node_id
        AND COALESCE(current_setting('hadron.boot_prompt_app_write', true), '') <> 'on' THEN
    NEW.boot_prompt_source := 'OWN';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS worker_boot_prompt_source_default ON workers;
CREATE TRIGGER worker_boot_prompt_source_default BEFORE INSERT OR UPDATE OF boot_prompt_node_id ON workers
FOR EACH ROW EXECUTE FUNCTION hadron_worker_boot_prompt_source_default();

-- The source is set exactly when the pointer is (plan section 4.1).
ALTER TABLE workers DROP CONSTRAINT IF EXISTS chk_workers_boot_prompt_source;
ALTER TABLE workers ADD CONSTRAINT chk_workers_boot_prompt_source CHECK ((boot_prompt_node_id IS NULL) = (boot_prompt_source IS NULL));

-- The installation pointers, copied once to the Workers of their pair that hold none (plan 4.5), source APP. Idempotent: a Worker
-- that holds a pointer is never written.
WITH install_pointer AS (
  SELECT aa.app_id, aa.agent_id, aa.boot_prompt_node_id AS node_id, aa.boot_prompt_urn AS urn
    FROM app_agents aa
   WHERE aa.boot_prompt_node_id IS NOT NULL
  UNION ALL
  SELECT c.app_id, c.agent_id, c.boot_prompt_node_id, c.boot_prompt_urn
    FROM app_agent_customizations c
   WHERE c.boot_prompt_node_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM app_agents aa WHERE aa.app_id = c.app_id AND aa.agent_id = c.agent_id)
)
UPDATE workers w
   SET boot_prompt_node_id = p.node_id, boot_prompt_urn = p.urn, boot_prompt_source = 'APP'
  FROM install_pointer p
 WHERE w.app_id = p.app_id AND w.agent_id = p.agent_id AND w.retired_at IS NULL AND w.boot_prompt_node_id IS NULL;
