-- amalit-server#8926 (S4 of the registry epic; QAIL = yes, Holger 2026-12-27): why a principal was released.
-- A released root name is retired, not recycled (cor:urn:010:01), except that it may go back to the person whose receipt names it
-- when it was released by the deletion of their account here or by an admin's displacement of an account made first under their
-- identity. A name released by a RENAME never goes back. So the tombstone says which it was: `rename`, `deletion` or `displacement`.
-- NULL is a tombstone with no reason (every release before this migration, a deletion without a stored receipt): it never goes back.
--
-- Expand-safe: a nullable column nothing of the previous image reads or writes; no data changes.
ALTER TABLE principals ADD COLUMN release_reason text;

-- Only a released principal carries a reason, so whatever puts a released principal back to `active` (a takeover: #8933, #8937) must
-- clear it in the same statement, or the database refuses it. The set of reasons is closed.
ALTER TABLE principals
  ADD CONSTRAINT chk_principals_release_reason
  CHECK (release_reason IS NULL OR (status = 'released' AND release_reason IN ('rename', 'deletion', 'displacement')));
