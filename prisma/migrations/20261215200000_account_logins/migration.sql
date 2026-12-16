-- hadron-server#6309 (slice 1, cor:agt:140:06 Proposed): the platform's own record of one model-account login of a team
-- App: the expiry its host reported, the account's owner and the two warnings posted. Additive: one new table.
-- expand-safe: the previous image never reads the table.
CREATE TABLE "account_logins" (
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "family" TEXT NOT NULL,
    "login_expires_at" TIMESTAMP(3),
    "owner_worker_id" TEXT,
    "owner_user_id" TEXT,
    "warned_24_at" TIMESTAMP(3),
    "warned_6_at" TIMESTAMP(3),
    "reported_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_logins_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "account_logins_app_label_host_family_uniq" ON "account_logins"("app_id", "label", "host", "family");
CREATE INDEX "account_logins_login_expires_at_idx" ON "account_logins"("login_expires_at");

ALTER TABLE "account_logins" ADD CONSTRAINT "account_logins_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- #6309: at most one owner of a login (a Worker or a person), also for a pushed database; and the account's owner Worker
-- is a typed Worker reference, under the same writer fence as every other one.
-- Shared verbatim with the tail of migration 20261215200000_account_logins; post-push.sql includes it.
ALTER TABLE "account_logins" DROP CONSTRAINT IF EXISTS "chk_account_logins_one_owner";
ALTER TABLE "account_logins" ADD CONSTRAINT "chk_account_logins_one_owner" CHECK (owner_worker_id IS NULL OR owner_user_id IS NULL);

DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "account_logins";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "account_logins"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.owner_worker_id');
