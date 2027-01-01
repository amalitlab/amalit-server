-- amalit-server#8935 (S10): who suspended or lifted which local user's identity at the registry. A new table: the previous server
-- version neither reads nor writes it, so a deploy that runs old and new side by side is safe.
CREATE TABLE "registry_admin_actions" (
    "id" TEXT NOT NULL,
    "actor_user_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target_user_id" TEXT,
    "detail" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "registry_admin_actions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "registry_admin_actions_actor_user_id_idx" ON "registry_admin_actions"("actor_user_id");

CREATE INDEX "registry_admin_actions_target_user_id_idx" ON "registry_admin_actions"("target_user_id");

CREATE INDEX "registry_admin_actions_created_at_idx" ON "registry_admin_actions"("created_at");
