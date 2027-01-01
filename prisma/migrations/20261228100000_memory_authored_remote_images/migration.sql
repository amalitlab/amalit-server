-- #9155 (cor:dmo:060:01, QAKO = memory): a per-memory switch for authored remote images. Additive; NO backfill:
-- NULL means "nobody has set it", and the server works out the class default, so a class change is right by itself
-- and a cloned memory starts empty.
ALTER TABLE "memories" ADD COLUMN "authored_remote_images" BOOLEAN;

CREATE TABLE "memory_remote_images_audits" (
    "id" TEXT NOT NULL,
    "memory_id" TEXT NOT NULL,
    "actor_user_id" TEXT NOT NULL,
    "previous_value" BOOLEAN,
    "new_value" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "memory_remote_images_audits_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "memory_remote_images_audits_memory_id_created_at_idx" ON "memory_remote_images_audits"("memory_id", "created_at");
