-- #6207 (#6346 BLIND F1): validate the NOT VALID CHECKs added by 20261211160000 (a task's waiting mark; the App's cap on
-- its end). VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE, so reads and writes continue while it scans. Every existing
-- row has no mark and no cap, so no row can fail either. After this the constraints match the ones post-push.sql builds,
-- so a replay from empty and a push agree.
ALTER TABLE "agent_tasks" VALIDATE CONSTRAINT "chk_agent_tasks_waiting_mark";
ALTER TABLE "agent_task_stall_schedule" VALIDATE CONSTRAINT "chk_agent_task_stall_schedule_waiting_max";
