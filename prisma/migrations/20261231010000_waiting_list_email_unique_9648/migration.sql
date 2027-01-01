-- #9648 (follow-up of #9619): a repeated address on the waiting list adds no row, also for simultaneous calls. The check was
-- a read then an insert, so two simultaneous first submissions of one address could both insert. The unique index decides now.
--
-- A MIGRATION THAT DELETES ROWS: rows already holding the same address twice (what the race could leave) are reduced to the
-- earliest one (created_at, then id). Only exact copies of one `email` value are touched. A repeated address adds no row and
-- answers the same, so the later copy carries nothing the answer ever used; its `requested_features` text is lost with it (the
-- earliest row keeps its own, even when it is NULL). The delete is not reversible: take the usual snapshot before the deploy
-- and run the read-only production count first:
--   SELECT count(*) AS rows, count(*) - count(DISTINCT email) AS rows_to_delete FROM waiting_list;

-- Run inside one transaction: LOCK TABLE needs one. `prisma migrate deploy` wraps the file in one already; a hand run
-- (psql -f) needs BEGIN before and COMMIT after, else the LOCK errors.
--
-- Hold the table against writes from the delete to the index build: an instance still running the old code during a rolling
-- deploy could otherwise commit a repeat between the two, and the index build would fail the migration and the boot. Reads go
-- on only until the DROP INDEX below: it takes ACCESS EXCLUSIVE on the table until the transaction ends, so a read waits
-- through the index build. The table is small, so that wait is short.
LOCK TABLE "waiting_list" IN SHARE ROW EXCLUSIVE MODE;

DELETE FROM "waiting_list" w
USING "waiting_list" d
WHERE w."email" = d."email"
  AND (d."created_at", d."id") < (w."created_at", w."id");

-- The plain index is replaced by the unique one (same column, same lookups).
DROP INDEX IF EXISTS "waiting_list_email_idx";
CREATE UNIQUE INDEX "waiting_list_email_key" ON "waiting_list"("email");
