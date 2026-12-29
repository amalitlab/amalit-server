-- amalit-server#8922 (S2a): storage for registry mode. Additive only: three nullable users columns with no default and seven new tables; nothing refuses on data.
-- The unique index on users.identity_id indexes NULLs only; building it still scans users and blocks writes meanwhile.
-- AlterTable
ALTER TABLE "users" ADD COLUMN     "email_code_verified_at" TIMESTAMP(3),
ADD COLUMN     "identity_id" TEXT,
ADD COLUMN     "registry_suspended_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "registry_state" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "feed_cursor" BIGINT,
    "directory" JSONB,
    "directory_etag" TEXT,
    "directory_fetched_at" TIMESTAMP(3),
    "last_registry_word_at" TIMESTAMP(3),
    "prefix_length" INTEGER,

    CONSTRAINT "registry_state_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registry_receipts" (
    "principal_id" TEXT NOT NULL,
    "receipt" TEXT NOT NULL,
    "hops" JSONB NOT NULL,
    "holder_server" TEXT NOT NULL,
    "stored_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "registry_receipts_pkey" PRIMARY KEY ("principal_id")
);

-- CreateTable
CREATE TABLE "registry_claims" (
    "id" TEXT NOT NULL,
    "reservation" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "identity_id" TEXT,
    "principal_id" TEXT,
    "previous_principal_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commit_by" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "stuck_at" TIMESTAMP(3),

    CONSTRAINT "registry_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registry_pending_links" (
    "jti" TEXT NOT NULL,
    "identity_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "flagged_at" TIMESTAMP(3),
    "link_hash" TEXT NOT NULL,
    "ceremony_hash" TEXT NOT NULL,
    "proof_method" TEXT NOT NULL,
    "proof_ok_at" TIMESTAMP(3),
    "email_address_tries" INTEGER NOT NULL DEFAULT 0,
    "email_code_tries" INTEGER NOT NULL DEFAULT 0,
    "email_code_hash" TEXT,

    CONSTRAINT "registry_pending_links_pkey" PRIMARY KEY ("jti")
);

-- CreateTable
CREATE TABLE "registry_used_link_ids" (
    "jti" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "registry_used_link_ids_pkey" PRIMARY KEY ("jti")
);

-- CreateTable
CREATE TABLE "registry_refused_links" (
    "id" TEXT NOT NULL,
    "identity_id" TEXT NOT NULL,
    "existing_user_id" TEXT NOT NULL,
    "issuer_server" TEXT NOT NULL,
    "hop_count" INTEGER NOT NULL,
    "proof_method" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolved_by" TEXT,

    CONSTRAINT "registry_refused_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registry_link_targets" (
    "user_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "registry_link_targets_pkey" PRIMARY KEY ("user_id","server_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "registry_claims_reservation_key" ON "registry_claims"("reservation");

-- CreateIndex
CREATE INDEX "registry_claims_created_at_idx" ON "registry_claims"("created_at");

-- CreateIndex
CREATE INDEX "registry_pending_links_identity_id_idx" ON "registry_pending_links"("identity_id");

-- CreateIndex
CREATE INDEX "registry_refused_links_identity_id_idx" ON "registry_refused_links"("identity_id");

-- CreateIndex
CREATE INDEX "registry_refused_links_existing_user_id_idx" ON "registry_refused_links"("existing_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "users_identity_id_key" ON "users"("identity_id");

-- AddForeignKey
ALTER TABLE "registry_receipts" ADD CONSTRAINT "registry_receipts_principal_id_fkey" FOREIGN KEY ("principal_id") REFERENCES "principals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registry_refused_links" ADD CONSTRAINT "registry_refused_links_existing_user_id_fkey" FOREIGN KEY ("existing_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registry_link_targets" ADD CONSTRAINT "registry_link_targets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- amalit-server#8922 (S2a): registry storage. Idempotent. Every existing `users` row has a NULL identity_id, so
-- neither check refuses on data. NOT VALID then VALIDATE, as docs/engineering/check-constraint-locks.md says for `users`.
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "chk_users_identity_id_format";
ALTER TABLE "users" ADD CONSTRAINT "chk_users_identity_id_format" CHECK ("identity_id" ~ '^[0-9a-f]{32}$') NOT VALID;
ALTER TABLE "users" VALIDATE CONSTRAINT "chk_users_identity_id_format";
ALTER TABLE "registry_state" DROP CONSTRAINT IF EXISTS "chk_registry_state_single_row";
ALTER TABLE "registry_state" ADD CONSTRAINT "chk_registry_state_single_row" CHECK ("id" = 1);
