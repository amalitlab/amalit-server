-- The waiting-task weight on an Agent (#6113, slice 1 of #6106): the hundredths a started task that only waits on an
-- open child counts toward the Agent's open-task limit. Default 100 (1.00), so no existing Agent changes behaviour.
-- expand-safe: the previous image runs against this schema (it never reads the column, and a constant default on a new
-- column rewrites no row). Nothing here refuses on data: no prod-preflight.
-- AlterTable
ALTER TABLE "agents" ADD COLUMN "waiting_task_weight_hundredths" INTEGER NOT NULL DEFAULT 100;

-- The waiting-task weight (#6113, slice 1 of #6106; cor:agt:060:05, cor:agt:050:04): how much a started task that only
-- waits on an open child counts toward the open-task limit, in hundredths. 100 (the default) is the count rule as it was;
-- the floor is 10 (0.10). Proposed and tunable.
ALTER TABLE agents DROP CONSTRAINT IF EXISTS chk_agents_waiting_task_weight;
ALTER TABLE agents ADD CONSTRAINT chk_agents_waiting_task_weight CHECK (waiting_task_weight_hundredths BETWEEN 10 AND 100);
