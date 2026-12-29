-- Make a restored production copy inert (amalit-server#8364). Run by scripts/dev-from-prod-snapshot.sh right after the restore
-- and before --sync, in ONE transaction (psql -1) from the repository root:  psql "$TARGET_URL" -v ON_ERROR_STOP=1 -1 -f this-file
-- The script drops the copy when this fails, so no half-cleaned database stays behind.
--
-- It does three things, and each stops the run with an error when it is not true:
--   1. The tables the dump leaves out (secret_app_keys, secret_versions, secret_change_requests, secret_root_check) hold no rows.
--   2. EVERY column of the copy whose name suggests a credential or encrypted text (the rule below) is on the list
--      scripts/dev-from-prod-credential-columns.tsv, as "made inert" or "left, because ...". A column on neither list stops the run.
--      So does a listed column that has an unknown action or no reason.
--   3. Each "made inert" column is made inert, by its action: null | value (a fixed text that opens nothing; only rows that hold a
--      value) | random (a new random value per row) | delete-rows. The copy can be older than this checkout: a table or column the
--      copy does not have is skipped (it holds nothing to make inert).
-- The rule is a NAME rule. A credential kept under a name it does not match is not found; the schema check in
-- scripts/dev-from-prod-inert.test.ts runs this file, and a reviewer adding a column reads the rule here.

CREATE TEMP TABLE credential_columns (table_name text, column_name text, action text, why text) ON COMMIT DROP;
\copy credential_columns FROM 'scripts/dev-from-prod-credential-columns.tsv'

DO $inert$
DECLARE
  r record;
  n bigint;
  bad text;
BEGIN
  -- 1. The tables the dump leaves out are empty.
  FOR r IN SELECT unnest(ARRAY['secret_app_keys', 'secret_versions', 'secret_change_requests', 'secret_root_check']) AS t LOOP
    IF to_regclass('public.' || r.t) IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM public.%I', r.t) INTO n;
      IF n > 0 THEN RAISE EXCEPTION 'dev-from-prod: % holds % rows; the dump leaves this table out', r.t, n; END IF;
    END IF;
  END LOOP;

  -- 2a. The list itself: a known action, and a reason for every entry.
  SELECT string_agg(table_name || '.' || column_name, ', ') INTO bad FROM credential_columns
   WHERE action NOT IN ('null', 'value', 'random', 'delete-rows', 'left') OR coalesce(btrim(why), '') = '';
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'dev-from-prod: credential list entries with an unknown action or no reason: %', bad; END IF;

  -- 2b. Every credential-like column of the copy is on the list. The rule: the name holds encrypt, _enc at its end, cipher, secret,
  --     token, passw, private_key, key_material, wrapped_key, api_key, signing_key, salt, verifier, credential or slug, and does not end in
  --     _hash, _id, _ids, _preview or _at and does not hold "tokens" (a count).
  SELECT string_agg(c.table_name || '.' || c.column_name, ', ' ORDER BY c.table_name, c.column_name) INTO bad
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
   WHERE c.table_schema = 'public' AND c.table_name <> '_prisma_migrations'
     AND c.column_name ~* '(encrypt|_enc$|cipher|secret|token|passw|private_key|key_material|wrapped_key|api_key|signing_key|salt|verifier|credential|slug)'
     AND c.column_name !~* '(_hash$|_id$|_ids$|_preview$|_at$|tokens)'
     AND NOT EXISTS (SELECT 1 FROM credential_columns l WHERE l.table_name = c.table_name AND l.column_name = c.column_name);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'dev-from-prod: credential-like columns on neither list (add each to scripts/dev-from-prod-credential-columns.tsv as made inert or left, with the reason): %', bad;
  END IF;

  -- 3. Make the columns inert.
  FOR r IN SELECT l.table_name AS t, l.column_name AS c, l.action AS a FROM credential_columns l WHERE l.action <> 'left' ORDER BY 1, 2 LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM information_schema.columns i
                               WHERE i.table_schema = 'public' AND i.table_name = r.t AND i.column_name = r.c);
    IF r.a = 'null' THEN
      EXECUTE format('UPDATE public.%I SET %I = NULL WHERE %I IS NOT NULL', r.t, r.c, r.c);
    ELSIF r.a = 'value' THEN
      EXECUTE format('UPDATE public.%I SET %I = %L WHERE %I IS NOT NULL', r.t, r.c, 'inert-restored-copy', r.c);
    ELSIF r.a = 'random' THEN
      EXECUTE format('UPDATE public.%I SET %I = md5(random()::text || clock_timestamp()::text || ctid::text) || md5(random()::text || ctid::text)', r.t, r.c);
    ELSE
      EXECUTE format('DELETE FROM public.%I', r.t);
    END IF;
  END LOOP;
END
$inert$;
