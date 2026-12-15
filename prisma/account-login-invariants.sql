-- #6309: the account's owner Worker is a typed Worker reference, under the same writer fence as every other one.
-- Shared verbatim with the tail of migration 20261215130000_account_logins; post-push.sql includes it.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "account_logins";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "account_logins"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.owner_worker_id');
