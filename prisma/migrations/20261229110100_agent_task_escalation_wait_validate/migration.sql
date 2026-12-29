-- #9338: validate the NOT VALID CHECK added by 20261229110000 (the App's escalation wait). VALIDATE CONSTRAINT takes
-- SHARE UPDATE EXCLUSIVE, so reads and writes continue while it scans. Every existing row has a null wait, so none can fail.
-- After this the constraint matches the one post-push.sql builds, so a replay from empty and a push agree.
ALTER TABLE "agent_task_stall_schedule" VALIDATE CONSTRAINT "chk_agent_task_stall_schedule_escalation_wait";
