-- #6311: task and assignment event codes as ticker wake reasons, with a task-tag and an assignee-role filter.
-- contract: expand-safe, the previous image runs against this schema. Four additive columns with defaults (an empty array
-- and three NULLs); nothing is rewritten and no constraint is added. The previous image never reads them, and the event codes
-- live in their own column so its mapping of `reasons` onto the closed TickerReason enum never meets a `task:` string.
ALTER TABLE tickers ADD COLUMN IF NOT EXISTS event_reasons TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE tickers ADD COLUMN IF NOT EXISTS event_tag TEXT;
ALTER TABLE tickers ADD COLUMN IF NOT EXISTS event_assignee_role TEXT;
ALTER TABLE tickers ADD COLUMN IF NOT EXISTS event_since TIMESTAMP(3);
