-- amalit-server#8933 (S8b): accept a link with a provider proof. Expand-safe: one nullable column on `pending_login_states` that the
-- previous server version never writes, a new table, and four nullable columns on `registry_refused_links`, which no earlier code
-- writes.

-- AlterTable
ALTER TABLE "pending_login_states" ADD COLUMN IF NOT EXISTS "link_proof_hash" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "link_proof_results" (
    "ceremony_hash" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "link_proof_results_pkey" PRIMARY KEY ("ceremony_hash")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "link_proof_results_expires_at_idx" ON "link_proof_results"("expires_at");

-- AlterTable
ALTER TABLE "registry_refused_links" ADD COLUMN IF NOT EXISTS "receipt" TEXT;
ALTER TABLE "registry_refused_links" ADD COLUMN IF NOT EXISTS "hops" JSONB;
ALTER TABLE "registry_refused_links" ADD COLUMN IF NOT EXISTS "proof_account_id" TEXT;
ALTER TABLE "registry_refused_links" ADD COLUMN IF NOT EXISTS "expires_at" TIMESTAMP(3);

-- The invariants, verbatim from prisma/link-proof-invariants.sql (which post-push.sql includes):
-- amalit-server#8933 (S8b): the proof-only provider leg of accepting a link, and the refused attempt's record. Idempotent. One
-- source, shared verbatim with migration 20270102030000_link_proof_8933.
--
-- A link-proof state carries the SHA-256 of the link ceremony's secret and nothing that could sign anyone in: no return_to, no
-- client_state, and no passkey ceremony hash. Every existing row has a NULL link_proof_hash (the column is new), so the check
-- refuses no data; `pending_login_states` holds only login states of at most 15 minutes.
ALTER TABLE "pending_login_states" DROP CONSTRAINT IF EXISTS "chk_pending_login_link_proof";
ALTER TABLE "pending_login_states" ADD CONSTRAINT "chk_pending_login_link_proof" CHECK (
  "link_proof_hash" IS NULL
  OR ("link_proof_hash" ~ '^[0-9a-f]{64}$' AND "return_to" IS NULL AND "client_state" IS NULL AND "ceremony_nonce_hash" IS NULL)
);

-- Who signed in at the provider for one link ceremony: at most five minutes, deleted when claimed.
ALTER TABLE "link_proof_results" DROP CONSTRAINT IF EXISTS "chk_link_proof_results_shape";
ALTER TABLE "link_proof_results" ADD CONSTRAINT "chk_link_proof_results_shape" CHECK (
  "ceremony_hash" ~ '^[0-9a-f]{64}$'
  AND "provider" IN ('google', 'github', 'apple')
  AND length("account_id") BETWEEN 1 AND 255
);

-- Gate condition 2 (F5 option 1): the refused attempt keeps the receipt, the chain and the proven sign-in for S13, until
-- `expires_at`; the sweep then empties those three. A row that holds any of them has an expiry. Rows written before this
-- migration hold none (no code wrote the table before S8b).
ALTER TABLE "registry_refused_links" DROP CONSTRAINT IF EXISTS "chk_registry_refused_links_expiry";
ALTER TABLE "registry_refused_links" ADD CONSTRAINT "chk_registry_refused_links_expiry" CHECK (
  ("receipt" IS NULL AND "hops" IS NULL AND "proof_account_id" IS NULL) OR "expires_at" IS NOT NULL
);
