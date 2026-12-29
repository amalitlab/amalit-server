-- #9338 (hrn:node:hadronmemory.com:specs:cor:agt:060:06, Holger QAOA): the App's optional wait before a queued task goes up a
-- model tier. Expand-safe: one nullable column, no default, no backfill, no rewrite; the previous image never names it and
-- ignores it (a null column is no wait, today's behaviour). Nothing here refuses on data: every existing row has no wait.
--
-- agent_task_stall_schedule is a small table, but the CHECK is added NOT VALID all the same (a brief lock, checked on new writes
-- from then on) and 20261229110100 validates it, as 20261211160000 did for waiting_max_minutes. The CHECK expression is
-- prisma/agent-task-escalation-wait-invariants.sql's (post-push), pinned equal by
-- src/modules/proj/lib/agentTasks/escalationWait9338.test.ts.
ALTER TABLE "agent_task_stall_schedule" ADD COLUMN IF NOT EXISTS "escalation_wait_minutes" INTEGER;

ALTER TABLE agent_task_stall_schedule DROP CONSTRAINT IF EXISTS chk_agent_task_stall_schedule_escalation_wait;
ALTER TABLE agent_task_stall_schedule ADD CONSTRAINT chk_agent_task_stall_schedule_escalation_wait CHECK (
  escalation_wait_minutes IS NULL OR escalation_wait_minutes BETWEEN 0 AND 10080
) NOT VALID;
