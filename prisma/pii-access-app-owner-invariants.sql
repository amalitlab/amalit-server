-- #6737: who owned a deleted App that has a personal-data access record. Prisma cannot model either object. One source;
-- migration 20261216010000_pii_access_app_owners ends with it verbatim (pinned by
-- src/modules/platform/lib/piiAccess/piiAccessDatabase6321.test.ts).

ALTER TABLE pii_access_app_owners DROP CONSTRAINT IF EXISTS chk_pii_access_app_owner;
ALTER TABLE pii_access_app_owners ADD CONSTRAINT chk_pii_access_app_owner CHECK (num_nonnulls(organization_id, owner_user_id) = 1);

-- In the transaction that first marks the App deleted, whatever code does it: an older build still running beside this one
-- stores the owner too. Only for an App with a record, so nothing is kept of any other. An App that is already deleted
-- keeps its first row. A live App whose row is removed outright goes with its owner's account, and leaves nobody to read.
CREATE OR REPLACE FUNCTION hadron_pii_access_app_owner() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO pii_access_app_owners (app_id, app_name, organization_id, owner_user_id, deleted_at)
    SELECT NEW.id, NEW.name, NEW.organization_id, NEW.owner_user_id, NEW.deleted_at
    WHERE EXISTS (SELECT 1 FROM pii_access_records WHERE app_id = NEW.id)
    ON CONFLICT (app_id) DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS pii_access_app_owner ON apps;
CREATE TRIGGER pii_access_app_owner AFTER UPDATE OF deleted_at ON apps
FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION hadron_pii_access_app_owner();
