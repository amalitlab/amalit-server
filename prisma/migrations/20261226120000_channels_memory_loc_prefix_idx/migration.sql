-- #8826 (slice C2 of #6382): a guarded write asks only for the Channels whose address overlaps its locs
-- (`protectedLocsCovering` in src/modules/core/lib/protectedLoc.ts). One half of that query is a Channel UNDER
-- a loc, `loc LIKE '<loc>:%'`. Under a non-C collation (the test databases use en_US.UTF-8) a plain btree on
-- `loc` does not serve a LIKE prefix; `text_pattern_ops` does under any collation. Expand-safe: an index only,
-- so the previous image runs against this schema. Prisma cannot model an operator class, so
-- prisma/post-push.sql carries the same statement (keep the two in lockstep).
CREATE INDEX IF NOT EXISTS channels_memory_loc_prefix_idx ON channels (memory_id, loc text_pattern_ops);
