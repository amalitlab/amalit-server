-- hadron-server#6561 (cor:dmo:060:08, Decided): a memory share may carry an end time. Additive: one nullable column, no backfill.
-- expand-safe: the previous image runs against this schema. It never reads the column, so it keeps serving a share past its end
-- time: rolling the image back, without clearing the column's rows first, makes every ended share work again.
ALTER TABLE "memory_shares" ADD COLUMN "ends_at" TIMESTAMP(3);
