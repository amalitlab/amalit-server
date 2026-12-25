-- #8433: the host an open session was last resumed from (SESSION_DRIVEN_ELSEWHERE compares against it, falling back
-- to sessions.host while it is null). Additive and nullable: the previous image runs against this schema (expand-safe),
-- and no backfill is needed because null means "use host". Not exposed on any read type.
ALTER TABLE "sessions" ADD COLUMN "last_driven_from_host" TEXT;
