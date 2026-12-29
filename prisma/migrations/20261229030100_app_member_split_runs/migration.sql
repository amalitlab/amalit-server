CREATE TABLE "app_member_split_runs" (
  "id" TEXT PRIMARY KEY,
  "owner_user_id" TEXT NOT NULL,
  "proof_hash" TEXT NOT NULL,
  "manifest" JSONB NOT NULL,
  "result_hash" TEXT NOT NULL,
  "completed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "app_member_split_runs_proof_hash_key" ON "app_member_split_runs"("proof_hash");
