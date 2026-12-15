-- #3672 / cor:agt:050:08: the carried finish of a person's task. Two nullable columns: expand-safe, the previous
-- image never writes them and every existing row has both NULL, which the CHECK admits.
ALTER TABLE "agent_tasks" ADD COLUMN "result_carried_words" TEXT;
ALTER TABLE "agent_tasks" ADD COLUMN "result_carried_by_worker_id" TEXT;
-- #3672 / cor:agt:050:08 (ruling 0241): a carried finish keeps the person's words and the carrying worker beside
-- the result. Both together or neither; only on a finished task; never changed once the task is finished.
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_task_carried_finish;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_task_carried_finish CHECK (
  (result_carried_words IS NULL AND result_carried_by_worker_id IS NULL)
  OR (status = 'finished' AND result_carried_words IS NOT NULL AND result_carried_by_worker_id IS NOT NULL
      AND btrim(result_carried_words) <> '')
);
CREATE OR REPLACE FUNCTION guard_agent_task_carried_finish() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.status = 'finished' AND (NEW.result_carried_words IS DISTINCT FROM OLD.result_carried_words
      OR NEW.result_carried_by_worker_id IS DISTINCT FROM OLD.result_carried_by_worker_id) THEN
    RAISE EXCEPTION 'A finished task''s carried words and carrier are immutable' USING ERRCODE = '23514', CONSTRAINT = 'chk_agent_task_carried_finish_immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS agent_task_carried_finish_immutable ON agent_tasks;
CREATE TRIGGER agent_task_carried_finish_immutable BEFORE UPDATE ON agent_tasks
FOR EACH ROW EXECUTE FUNCTION guard_agent_task_carried_finish();
-- #1162: the carrying worker is a typed Worker reference, so agent_tasks' fence trigger is re-created with the full list
-- plus it (the closed inventory, src/modules/platform/lib/workerReferenceFence1162.test.ts). post-push applies this file
-- after worker-reference-invariants.sql, so this definition is the one that stands.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "agent_tasks";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "agent_tasks"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.owner_worker_id', 'w:$.assignee_worker_id', 'w:$.assigned_by_worker_id', 'w:$.created_by_worker_id', 'w:$.updated_by_worker_id', 'w:$.requirements.excludeWorkerIds[*]', 'w:$.result_carried_by_worker_id');
