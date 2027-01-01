-- #721 slice 1: Edge.type, a free-string discriminator (default 'relation'). Additive: a constant default makes this a
-- metadata-only change on current Postgres, the previous image runs against it, and nothing reads the column yet.
ALTER TABLE "edges" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'relation';
-- pending_edges holds an edge until its target exists; promotion must carry the type, so it gets the column too.
ALTER TABLE "pending_edges" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'relation';
