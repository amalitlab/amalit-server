CREATE TABLE "app_member_split_runs" (
  "id" TEXT PRIMARY KEY,
  "owner_user_id" TEXT NOT NULL,
  "proof_hash" TEXT NOT NULL UNIQUE,
  "manifest" JSONB NOT NULL,
  "result_hash" TEXT NOT NULL,
  "completed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
