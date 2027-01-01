-- #6834: validate the NOT VALID CHECKs added by 20261222120000. VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE, so reads and
-- writes continue while it scans. It scans for a row that violates first and refuses with HDPRF (#3770) if one exists, so a
-- stray blank type defers this migration to the next boot (the constraint stays NOT VALID, enforced on new writes) instead
-- of stopping boot with a plain error. Read-only: it deletes and rewrites nothing. After it the constraints match the ones
-- post-push.sql builds, so a replay from empty and a push agree.
DO $$
DECLARE
  bad_edges bigint;
  bad_pending bigint;
BEGIN
  SELECT count(*) INTO bad_edges FROM (SELECT 1 FROM "edges" WHERE "type" !~ '[^[:space:]]' LIMIT 100) s;
  SELECT count(*) INTO bad_pending FROM (SELECT 1 FROM "pending_edges" WHERE "type" !~ '[^[:space:]]' LIMIT 100) s;
  IF bad_edges + bad_pending > 0 THEN
    RAISE EXCEPTION 'refusing to validate the edge type CHECKs: % edges and % pending_edges rows have a blank type (counts capped at 100)', bad_edges, bad_pending
      USING ERRCODE = 'HDPRF',
            HINT = 'Fix the rows (the preflight lists them); the next boot retries (#6834).';
  END IF;
END $$;

ALTER TABLE "edges" VALIDATE CONSTRAINT "chk_edges_type_not_blank";
ALTER TABLE "pending_edges" VALIDATE CONSTRAINT "chk_pending_edges_type_not_blank";
