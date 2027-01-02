-- amalit-server#8938 (S14 item 2): where a reissue stands. Three nullable columns, no data change: the previous
-- server version neither reads nor writes them.
ALTER TABLE "registry_state" ADD COLUMN "reissue_old_kid" TEXT;
ALTER TABLE "registry_state" ADD COLUMN "reissue_done_at" TIMESTAMP(3);
ALTER TABLE "registry_receipts" ADD COLUMN "reissue_status" TEXT;
