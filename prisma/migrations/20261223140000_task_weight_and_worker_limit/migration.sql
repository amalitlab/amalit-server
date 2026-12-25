-- #6114 (slice 2 of #6106): an Agent's weight expression, a task's own weight and a worker's own lower open-task limit.
-- expand-safe: the previous image runs against this schema (it never reads the new columns; the task weight's constant
-- default rewrites no row, and the reset trigger only rewrites the new column). Nothing here refuses on data: every
-- existing row takes the defaults (null, 100, null), which every new CHECK admits. No prod-preflight.
-- AlterTable
ALTER TABLE "agents" ADD COLUMN "weight_expression" TEXT;
ALTER TABLE "agent_tasks" ADD COLUMN "weight_hundredths" INTEGER NOT NULL DEFAULT 100;
ALTER TABLE "workers" ADD COLUMN "open_task_limit" INTEGER;

-- #6114 (slice 2 of #6106; draft rule spec-drafts:agt:task-weight-and-worker-limit, Proposed): an Agent's weight
-- expression is at most 2,000 characters.
ALTER TABLE agents DROP CONSTRAINT IF EXISTS chk_agents_weight_expression_length;
ALTER TABLE agents ADD CONSTRAINT chk_agents_weight_expression_length CHECK (weight_expression IS NULL OR char_length(weight_expression) <= 2000);

-- #6114: a task's own weight, in hundredths: from 10 (0.1, the floor) to 10,000 (100, the ceiling); 100 is the default.
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_tasks_weight_hundredths;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_weight_hundredths CHECK (weight_hundredths BETWEEN 10 AND 10000);

-- #6114: a worker's own open-task limit, from 1 to 100 when set (it only lowers its Agent's; the writer refuses more).
ALTER TABLE workers DROP CONSTRAINT IF EXISTS chk_workers_open_task_limit;
ALTER TABLE workers ADD CONSTRAINT chk_workers_open_task_limit CHECK (open_task_limit IS NULL OR open_task_limit BETWEEN 1 AND 100);

-- #6114 (the build's answer to the draft's open point; Petra's ruling as PM, Proposed): a task's own weight is its
-- assignee's statement, so any change of assignee (a reassignment, a hand-back, a match after one) returns it to the
-- default. In the database, so every writer of the assignee, the previous image's included, keeps it.
CREATE OR REPLACE FUNCTION agent_task_weight_reset_on_assignee() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.assignee_worker_id IS DISTINCT FROM OLD.assignee_worker_id OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id THEN
    NEW.weight_hundredths := 100;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_tasks_weight_reset_on_assignee ON agent_tasks;
CREATE TRIGGER trg_agent_tasks_weight_reset_on_assignee
  BEFORE UPDATE OF assignee_worker_id, assignee_user_id ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION agent_task_weight_reset_on_assignee();
