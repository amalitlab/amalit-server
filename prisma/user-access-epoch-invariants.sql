-- amalit-server#9637 (End access): the users CHECK on the access number. Shipped by migration 20261231090000_user_access_end;
-- kept apart from the audit's CHECK (user-access-end-invariants.sql) so that a migration re-adding that one does not lock and
-- scan users (amalit-server#9738, BLIND F2).
-- The access number only goes up: a sign-in token is judged against it, so lowering it would revive ended tokens.
ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_access_epoch;
-- NOT VALID, then VALIDATE: the scan of users runs in VALIDATE, which on its own takes only SHARE UPDATE EXCLUSIVE.
-- Inside one transaction with the ADD (as in the migration) the ADD's ACCESS EXCLUSIVE lock is held to the commit anyway;
-- the split shortens the lock only where the statements run on their own (post-push).
ALTER TABLE users ADD CONSTRAINT chk_users_access_epoch CHECK (access_epoch >= 0) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT chk_users_access_epoch;
