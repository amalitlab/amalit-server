-- amalit-server#8923 (S2b): `users.email_code_verified_at` says the person completed a sign-in email this server mailed to
-- the CURRENT address (D-2026-12-25-003), so a statement that changes the address and sets no new stamp empties it.
-- Idempotent. No row is rewritten and nothing refuses on data.
CREATE OR REPLACE FUNCTION hadron_users_clear_email_stamp() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email AND NEW.email_code_verified_at IS NOT DISTINCT FROM OLD.email_code_verified_at THEN
    NEW.email_code_verified_at := NULL;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS users_clear_email_stamp ON "users";
CREATE TRIGGER users_clear_email_stamp BEFORE UPDATE OF email ON "users"
  FOR EACH ROW EXECUTE FUNCTION hadron_users_clear_email_stamp();
