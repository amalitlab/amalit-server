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
