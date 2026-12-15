-- #5902 (hrn:node:hadronmemory.com:specs:cor:agt:050:09): the Agent's "edit any task" setting. Off on every existing
-- row, so no Agent changes behaviour. Cannot refuse on data (no HDPRF). Expand-safe: an older build ignores the column.

-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "may_edit_any_task" BOOLEAN NOT NULL DEFAULT false;
