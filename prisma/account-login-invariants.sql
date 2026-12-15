-- #6309: at most one owner of a login (a Worker or a person), also for a pushed database; and the account's owner Worker
-- is a typed Worker reference, under the same writer fence as every other one.
-- Shared verbatim with the tail of migration 20261215200000_account_logins; post-push.sql includes it.
ALTER TABLE "account_logins" DROP CONSTRAINT IF EXISTS "chk_account_logins_one_owner";
ALTER TABLE "account_logins" ADD CONSTRAINT "chk_account_logins_one_owner" CHECK (owner_worker_id IS NULL OR owner_user_id IS NULL);

DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "account_logins";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "account_logins"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.owner_worker_id');
