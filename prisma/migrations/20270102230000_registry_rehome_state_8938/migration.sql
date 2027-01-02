-- amalit-server#8938 (S14 item 5): where a person's rehome request stands. Two nullable columns, no data change:
-- the previous server version neither reads nor writes them.
ALTER TABLE "registry_receipts" ADD COLUMN "rehome_status" TEXT;
ALTER TABLE "registry_receipts" ADD COLUMN "rehome_requested_at" TIMESTAMP(3);
