-- amalit-server#9906 slice C: the creation audit of the App key that reads its owner's private memory. A new table, no foreign key;
-- expand-safe (an older server never reads or writes it).
CREATE TABLE "app_key_private_read_audits" (
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "app_key_id" TEXT NOT NULL,
    "actor_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_key_private_read_audits_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "app_key_private_read_audits_app_id_created_at_idx" ON "app_key_private_read_audits"("app_id", "created_at");
