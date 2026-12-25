-- #3951 (cor:dmo:050:09): an Agent's memory item may mark its memory for retrieval by the server-owned chat turn.
-- Additive, with a constant default: existing items stay unmarked, and no row is rewritten.
ALTER TABLE "agent_memory_items" ADD COLUMN "retrieval" BOOLEAN NOT NULL DEFAULT false;
