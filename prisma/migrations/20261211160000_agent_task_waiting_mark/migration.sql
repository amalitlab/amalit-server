-- #6207 (hrn:node:hadronmemory.com:specs:cor:agt:050:15, exception "A task waiting on a gate"; Holger QDS A, QEA A, QEB A,
-- QEC B): a task's waiting mark and the App's cap on its end. Expand-safe: four nullable columns, no default, no backfill,
-- no rewrite; the previous image never names them, and the end trigger below ends a mark on that image's finish, cancel
-- or reassignment too. Nothing here refuses on data: every existing row has no mark and no cap.
--
-- agent_tasks is written by every task operation, so nothing here scans it under a lock that blocks writes (#2944, #5077
-- and #4856 precedent; #6346 BLIND F1): both CHECKs are added NOT VALID (a brief lock, checked on new writes from then
-- on) and 20261211160100 validates them. No other table's constraint is touched. The CHECK expressions, the function
-- and the trigger are prisma/agent-task-waiting-invariants.sql's (post-push), pinned equal by
-- src/modules/proj/lib/agentTasks/stallWaiting6207.test.ts.
ALTER TABLE "agent_tasks" ADD COLUMN IF NOT EXISTS "waiting_reason" TEXT;
ALTER TABLE "agent_tasks" ADD COLUMN IF NOT EXISTS "waiting_until" TIMESTAMP(3);
ALTER TABLE "agent_tasks" ADD COLUMN IF NOT EXISTS "waiting_ended_at" TIMESTAMP(3);
ALTER TABLE "agent_task_stall_schedule" ADD COLUMN IF NOT EXISTS "waiting_max_minutes" INTEGER;

-- #6207 (hrn:node:hadronmemory.com:specs:cor:agt:050:15, exception "A task waiting on a gate"; Holger QEA A, QEC B): a task's
-- waiting mark. One source, shared verbatim with migration 20261211160000_agent_task_waiting_mark (pinned by
-- src/modules/proj/lib/agentTasks/stallWaiting6207.test.ts). Idempotent: CREATE OR REPLACE, then drop-then-add. Post-push adds
-- both CHECKs validated; the migration adds the same expressions NOT VALID and 20261211160100 validates them (#6346 BLIND F1).

-- The mark is a reason (1 to 2,000 characters, not blank) and an end time, set together and only on a started task. It is
-- not a status: the task stays started (cor:agt:050:02 untouched).
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_tasks_waiting_mark;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_waiting_mark CHECK (
  (waiting_reason IS NULL AND waiting_until IS NULL) OR
  (waiting_reason IS NOT NULL AND length(btrim(waiting_reason)) BETWEEN 1 AND 2000 AND waiting_until IS NOT NULL
    AND status::text = 'started')
) NOT VALID;

-- QEC: the mark also ends when the task finishes, is cancelled or loses its assignee, in that same write. Every path that
-- moves a task out of `started` (finish, cancel, hand-back, any later writer) or changes its assignee (reassignment)
-- passes this trigger, so no resolver has to remember it, and the previous image (which does not know the columns) ends a
-- mark the same way. `waiting_ended_at` is that instant (acceptance 3 and item 4(c); #6346 BLIND F2): the no-progress window
-- counts from it. The current build clears the mark in its own lifecycle write and records the actor's clear event, so this
-- fires only for a writer that does not know the columns. The columns hold naive UTC, so the clock is read AT TIME ZONE 'UTC'.
CREATE OR REPLACE FUNCTION agent_tasks_waiting_mark_end() RETURNS trigger AS $$
BEGIN
  IF OLD.waiting_reason IS NOT NULL AND NEW.waiting_reason IS NOT NULL AND (
    NEW.status::text IS DISTINCT FROM 'started'
    OR NEW.assignee_worker_id IS DISTINCT FROM OLD.assignee_worker_id
    OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id
  ) THEN
    NEW.waiting_ended_at := (clock_timestamp() AT TIME ZONE 'UTC');
    NEW.waiting_reason := NULL;
    NEW.waiting_until := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

DROP TRIGGER IF EXISTS trg_agent_tasks_waiting_mark_end ON agent_tasks;
CREATE TRIGGER trg_agent_tasks_waiting_mark_end BEFORE UPDATE ON agent_tasks
  FOR EACH ROW EXECUTE FUNCTION agent_tasks_waiting_mark_end();

-- The App's cap on a mark's end (`waiting_max_minutes`): 1 to 10080 minutes; NULL means the default, 1440. Its own CHECK, so
-- the existing chk_agent_task_stall_schedule_range is left as it is (#6346 BLIND F1).
ALTER TABLE agent_task_stall_schedule DROP CONSTRAINT IF EXISTS chk_agent_task_stall_schedule_waiting_max;
ALTER TABLE agent_task_stall_schedule ADD CONSTRAINT chk_agent_task_stall_schedule_waiting_max CHECK (
  waiting_max_minutes IS NULL OR waiting_max_minutes BETWEEN 1 AND 10080
) NOT VALID;
