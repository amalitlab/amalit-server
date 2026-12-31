-- #9648 (follow-up of #9619): a repeated address on the waiting list adds no row, also for simultaneous calls. The check was
-- a read then an insert, so two simultaneous first submissions of one address could both insert. The unique index decides now.
--
-- A MIGRATION THAT DELETES ROWS: rows already holding the same address twice (what the race could leave) are reduced to the
-- earliest one (created_at, then id); a repeated address adds no row, so the later copy carries nothing the answer ever used.
-- Only exact copies of one `email` value are touched. Needs its read-only production count first:
--   SELECT count(*) - count(DISTINCT email) FROM waiting_list;
DELETE FROM "waiting_list" w
USING "waiting_list" d
WHERE w."email" = d."email"
  AND (d."created_at", d."id") < (w."created_at", w."id");

-- The plain index is replaced by the unique one (same column, same lookups).
DROP INDEX IF EXISTS "waiting_list_email_idx";
CREATE UNIQUE INDEX "waiting_list_email_key" ON "waiting_list"("email");
