-- #6242 (hrn:node:hadronmemory.com:specs:cor:agt:080:24, ruling QWV = yes, Holger 2026-12-22): the CONTRACT step of #6159/#6241.
-- The AppGrant names workers.staff and app.members leave the closed list. They stay as signed Grant ACTIONS (the grants table
-- and its action registry are not touched); only app_grants.name loses them.
--
-- Contract: depends on #6241 (merged as 2af2f237e4, served since 0.121.0 = 41d9527b63) having shipped. The previous image (0.121.0)
-- still accepts both names in grantApp; against this schema its insert of either fails at the CHECK, which is the refusal of an
-- older client that Holger approved (no cut-off date). Expand-safe for everything else: no column, no index and no other table
-- changes. If this migration refuses, boot serves THIS release's code against the old CHECK: that code no longer maps the two
-- names, so revokeAppGrant(name: either) is refused as an unknown enum value, and an unfiltered appWorkerGrants fails on a row
-- that carries one (the non-null AppGrant.name); filtered to ticker.subscribe-workers it works. Later migrations wait too (the
-- general HDPRF behaviour). So the production count must be recorded as zero live and zero ended rows before this ships.
--
-- Preflight: refuses with HDPRF (boot then serves the schema that exists and logs db.migration.refused_preflight) when ANY
-- app_grants row carries either name, live or ended (revoked). It deletes nothing and rewrites nothing: an ended row is history
-- (who gave a grant and who revoked it, and when) and is never removed here. If it refuses on an ended row, the PR does not
-- choose a remedy (relax the CHECK for ended rows, or keep the names readable for old rows only): that is a question for Holger.
-- The production count is a read-only check with its own register row, separate for live and ended rows; this file runs no count.
DO $$
DECLARE live bigint; ended bigint;
BEGIN
  SELECT count(*) FILTER (WHERE revoked_at IS NULL), count(*) FILTER (WHERE revoked_at IS NOT NULL)
    INTO live, ended
    FROM app_grants WHERE name IN ('workers.staff', 'app.members');
  IF live + ended > 0 THEN
    RAISE EXCEPTION 'app_grants: % live and % ended row(s) carry workers.staff or app.members; none may before the names leave the list', live, ended
      USING ERRCODE = 'HDPRF',
            DETAIL = 'live rows: ' || live || ', ended (revoked) rows: ' || ended,
            HINT = 'Revoking a live row does not clear this refusal (an ended row is refused too), and this release has no call that removes or reads such a row. Nothing is deleted here. Ask Holger which remedy to use (relax the CHECK for ended rows, or keep the names readable for old rows only).';
  END IF;
END $$;

-- The CHECK is the one the newest earlier migration (20261103160000) and prisma/ticker-invariants.sql wrote, minus the two
-- names. ADD CONSTRAINT takes ACCESS EXCLUSIVE on app_grants and scans every row; the table holds at most one live row per
-- App, worker and name, so the scan is short (bounds.ts, "Lock duration"). This note evaluates; it authorizes no production DDL.
ALTER TABLE app_grants DROP CONSTRAINT IF EXISTS chk_app_grants_shape;
ALTER TABLE app_grants ADD CONSTRAINT chk_app_grants_shape CHECK (
  name IN ('ticker.subscribe-workers')
);
