-- amalit-server#8922 (S2a): registry storage. Idempotent. Every existing `users` row has a NULL identity_id, so
-- neither check refuses on data. NOT VALID then VALIDATE, as docs/engineering/check-constraint-locks.md says for `users`.
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "chk_users_identity_id_format";
ALTER TABLE "users" ADD CONSTRAINT "chk_users_identity_id_format" CHECK ("identity_id" ~ '^[0-9a-f]{32}$') NOT VALID;
ALTER TABLE "users" VALIDATE CONSTRAINT "chk_users_identity_id_format";
ALTER TABLE "registry_state" DROP CONSTRAINT IF EXISTS "chk_registry_state_single_row";
ALTER TABLE "registry_state" ADD CONSTRAINT "chk_registry_state_single_row" CHECK ("id" = 1);
