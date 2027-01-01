-- #6360: the role task a node write says it followed, on the node and on the revision row of the edit.
-- Expand only: nullable columns with no default, so the previous image runs against this schema and no row is rewritten.
ALTER TABLE "nodes"
  ADD COLUMN "updated_using" TEXT,
  ADD COLUMN "updated_using_revision" INTEGER,
  ADD COLUMN "updated_using_reason" TEXT;

ALTER TABLE "node_revisions"
  ADD COLUMN "updated_using" TEXT,
  ADD COLUMN "updated_using_revision" INTEGER,
  ADD COLUMN "updated_using_reason" TEXT;
