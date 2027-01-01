-- #4574 stage 3 (App role removal, Holger's staged ruling of 2026-11-18): physically remove the stored `apps.role` column
-- and its enum type "AppMembershipRole", which nothing else uses. Stage 1 (#4469) made the `role` argument accepted and
-- ignored and `App.role` a constant READER; stage 2 (#7791, merge 60b9eee2) removed both from the SDL and is deployed
-- (us.amalit.ai serves e15bc4898e, which contains it). No code reads or writes the column on main (the Prisma schema,
-- raw SQL, seeds and fixtures were checked at e15bc4898e). The column's only dependent object is its own default.
--
-- contract: depends on stage 2 deployed. That image and every earlier one still select `apps.role` through the Prisma
-- client, so every App read on a pre-stage-3 image FAILS with P2022 from the moment this drop applies until the new
-- image serves. Safe only because the alpha deploy stops the old container before the new image migrates (the #5063
-- PR 2 and #6254 precedent, coordinator ruling, team chat #147185).
--
-- HDPRF refusal (#3770): refuses only while a view or rule, a trigger, or a function still reads `apps.role`, or while
-- another column or a function still uses the enum type (looked up in the catalog), and while `apps` is busy. It refuses
-- nothing on data: stage 1 turned the value into a constant READER that nothing reads. Boot then marks this migration rolled back and serves the schema that
-- exists (the column stays, which the new client ignores). A function is any one outside pg_catalog and
-- information_schema that no extension owns. A SQL-standard body (BEGIN ATOMIC) records its column dependencies and is
-- matched on them; every other body is text Postgres does not parse for dependencies, so it is matched on its text: a
-- body naming both `apps` and `role` as words, in any letter case, refuses. Text cannot tell which relation `role`
-- belongs to, so the match over-refuses on purpose: a false refusal only defers the drop to the next boot, and a
-- missed reader would fail at run time after it. No function matches today.
--
-- Locks: `apps` is locked up front, under the lock timeout, in the mode the drop needs (ACCESS EXCLUSIVE). A lock that is
-- not granted in time (lock_not_available, 55P03) or a deadlock (40P01) is turned into the HDPRF refusal, so a busy
-- table defers the migration to the next boot instead of stopping boot. No explicit BEGIN/COMMIT: Prisma runs the file
-- in one transaction, so SET LOCAL holds for it and an HDPRF refusal leaves nothing applied. Idempotent: a second run
-- changes nothing.
--
-- ROLLBACK: after this migration no pre-stage-3 image can serve (P2022 on every App read). Recovery is the reverse DDL,
-- run as the owner under a grant, BEFORE rolling the image back; every row comes back READER. Since stage 1 (#4469)
-- nothing reads or writes the stored value, and Apps created before it may have held other values (the production
-- distribution is in the preflight receipt); the rollback does not restore them:
--   CREATE TYPE "AppMembershipRole" AS ENUM ('OWNER', 'ADMIN', 'CONTRIBUTOR', 'READER');
--   ALTER TABLE apps ADD COLUMN role "AppMembershipRole" NOT NULL DEFAULT 'READER';

SET LOCAL lock_timeout = '10s';

DO $$
BEGIN
  LOCK TABLE "apps" IN ACCESS EXCLUSIVE MODE;
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'refusing to drop apps.role: the table is busy (%)', SQLSTATE
      USING ERRCODE = 'HDPRF',
            HINT = 'The next boot retries (#4574); nothing was applied.';
END $$;

DO $$
DECLARE
  readers text;
BEGIN
  SELECT string_agg(DISTINCT what, ', ' ORDER BY what) INTO readers FROM (
    -- A view, materialized view or rule whose query reads apps.role.
    SELECT 'view or rule ' || r.ev_class::regclass::text AS what
    FROM pg_depend d
    JOIN pg_rewrite r ON r.oid = d.objid
    JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
    WHERE d.classid = 'pg_rewrite'::regclass AND d.refobjid = 'apps'::regclass AND a.attname = 'role'
    UNION ALL
    -- A trigger whose WHEN clause, or whose UPDATE OF list, names apps.role (the tgattr test and the pg_depend row
    -- overlap on purpose: either alone catches UPDATE OF role, the pair covers a WHEN clause too).
    SELECT 'trigger ' || t.tgname
    FROM pg_trigger t
    JOIN pg_attribute a ON a.attrelid = t.tgrelid
    WHERE t.tgrelid = 'apps'::regclass AND a.attname = 'role'
      AND (a.attnum = ANY (t.tgattr::int2[])
        OR EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_trigger'::regclass AND d.objid = t.oid
                     AND d.refobjid = t.tgrelid AND d.refobjsubid = a.attnum))
    UNION ALL
    -- A function whose body names apps and role (over-refuses on purpose, see the header), or whose SQL-standard body
    -- depends on the column, or that takes or returns the enum type.
    SELECT 'function ' || p.oid::regprocedure::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = 'pg_proc'::regclass AND e.objid = p.oid AND e.deptype = 'e')
      AND ((p.prosrc ~* '\mapps\M' AND p.prosrc ~* '\mrole\M')
        OR EXISTS (SELECT 1 FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                   WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.refobjid = 'apps'::regclass
                     AND a.attname = 'role')
        OR EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                     AND d.refobjid = to_regtype('"AppMembershipRole"')))
    UNION ALL
    -- Any other column of the enum type.
    SELECT 'column ' || a.attrelid::regclass::text || '.' || a.attname
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    WHERE a.atttypid = to_regtype('"AppMembershipRole"') AND NOT a.attisdropped
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND NOT (a.attrelid = 'apps'::regclass AND a.attname = 'role')
  ) found;
  IF readers IS NOT NULL THEN
    RAISE EXCEPTION 'refusing to drop apps.role: still read by %', readers
      USING ERRCODE = 'HDPRF',
            HINT = 'Drop or rewrite the reader first (#4574); the column stays until then.';
  END IF;
END $$;

-- The reader check above looks only at what it can name. Anything else that depends on the column or on the enum type
-- (an array column of the enum, a domain over it, a composite type with an enum attribute, a policy, a generated
-- column) makes the plain DROP fail with 2BP01, which stops boot (#3236). The drops therefore run in one block that
-- turns dependent_objects_still_exist into the HDPRF refusal; the file is one transaction, so the refusal also undoes
-- a column drop that already ran.
DO $$
BEGIN
  ALTER TABLE "apps" DROP COLUMN IF EXISTS "role";
  DROP TYPE IF EXISTS "AppMembershipRole";
EXCEPTION
  WHEN dependent_objects_still_exist THEN
    RAISE EXCEPTION 'refusing to drop apps.role: another object still depends on it or on the enum type (%)', SQLERRM
      USING ERRCODE = 'HDPRF',
            HINT = 'Drop or rewrite the dependent object first (#4574); nothing was applied.';
END $$;
