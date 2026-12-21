-- The server reads `ama:` URNs as well as `hrn:` and `urn:`, and still writes `hrn:` (hadron-server#4534, PR 2). Two
-- database guards know the scheme; both now also accept or refuse `ama:` as they do `hrn:`. No stored value changes.

-- 1. memories.urn holds the bare `<root>:<slug>`. Refuse the rendered form under the new scheme too. NOT VALID as before: it
--    judges writes from here on and never re-checks old rows. Mirrors post-push.sql.
ALTER TABLE memories DROP CONSTRAINT IF EXISTS chk_memory_urn_not_prefixed;
ALTER TABLE memories
  ADD CONSTRAINT chk_memory_urn_not_prefixed
  CHECK (lower(urn) NOT LIKE 'hrn:mem:%' AND lower(urn) NOT LIKE 'hrn:memory:%'
     AND lower(urn) NOT LIKE 'ama:mem:%' AND lower(urn) NOT LIKE 'ama:memory:%') NOT VALID;

-- 2. The slug loc of a memory, read with any scheme. Mirrors git-mirror-obligation-invariants.sql; only the pattern changed.
CREATE OR REPLACE FUNCTION hadron_root_page_slug_loc(v_urn text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $root_page_slug_loc$
BEGIN
  IF v_urn IS NULL OR v_urn = '' THEN
    RETURN NULL;
  END IF;
  v_urn := regexp_replace(v_urn, '^(ama|hrn|urn):(mem|memory):', '');
  v_urn := replace(v_urn, '::', ':');
  -- Exactly two non-empty atoms (org, slug): the single-atom memory slug. Any other shape (no
  -- separator, an empty half, three or more atoms — a compound slug, or a trailing colon, which is a
  -- third, empty atom) has no slug loc. #5798 item 3: matches rootLocForMemory (loadNodeFromFs.ts),
  -- pinned by rootLocParity5798.test.ts; split_part could not see an empty THIRD atom.
  IF v_urn !~ '^[^:]+:[^:]+$' THEN
    RETURN NULL;
  END IF;
  RETURN split_part(v_urn, ':', 2);
END
$root_page_slug_loc$;
