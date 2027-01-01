-- #9338 (hrn:node:hadronmemory.com:specs:cor:agt:060:06, Holger QAOA): the App's optional wait before a queued task goes up a
-- model tier. One source, shared verbatim with migration 20261229110000_agent_task_escalation_wait (pinned by
-- src/modules/proj/lib/agentTasks/escalationWait9338.test.ts). Idempotent: drop-then-add. Post-push adds the CHECK validated;
-- the migration adds the same expression NOT VALID and 20261229110100 validates it (the waiting_max_minutes pattern, #6346 BLIND F1).

-- 0 to 10080 minutes; NULL and 0 both mean no wait. Its own CHECK, so chk_agent_task_stall_schedule_range (whose windows
-- start at 1) is left as it is.
ALTER TABLE agent_task_stall_schedule DROP CONSTRAINT IF EXISTS chk_agent_task_stall_schedule_escalation_wait;
ALTER TABLE agent_task_stall_schedule ADD CONSTRAINT chk_agent_task_stall_schedule_escalation_wait CHECK (
  escalation_wait_minutes IS NULL OR escalation_wait_minutes BETWEEN 0 AND 10080
);
