-- Make a restored production copy inert (amalit-server#8364). Run by scripts/dev-from-prod-snapshot.sh right after the restore
-- and before --sync, in ONE transaction (psql -1) from the repository root:  INERT_LIST=… psql "$TARGET_URL" -v ON_ERROR_STOP=1 -1 -f this-file
-- The script drops the copy when this fails, so no half-cleaned database stays behind.
--
-- It does three things, and each stops the run with an error when it is not true:
--   1. The tables the dump leaves out (secret_app_keys, secret_versions, secret_change_requests, secret_root_check) hold no rows.
--   2. EVERY column of the copy whose name suggests a credential or encrypted text (the rule below) is on the list
--      scripts/dev-from-prod-credential-columns.tsv, as "made inert" or "left, because ...". A column on neither list stops the run.
--      So does a listed column that has an unknown action or no reason.
--   3. Each "made inert" column is made inert, by its action: null | value (a fixed text that opens nothing; only rows that hold a
--      value) | random (a new random value per row) | strip-url (an address loses its user-info, query and fragment) |
--      strip-url-path (the same, and its path: scheme, host and port stay) |
--      empty-array | delete-rows. The copy can be older than this checkout: a table or column the
--      copy does not have is skipped (it holds nothing to make inert).
-- The rule is a NAME rule. A credential kept under a name it does not match is not found; the schema check in
-- scripts/dev-from-prod-inert.test.ts runs this file, and a reviewer adding a column reads the rule here.

-- The list file: the environment variable INERT_LIST, else the repository's own (relative to the repository root).
\set listdata `cat "${INERT_LIST:-scripts/dev-from-prod-credential-columns.tsv}"`
CREATE TEMP TABLE credential_columns (table_name text, column_name text, action text, why text) ON COMMIT DROP;
INSERT INTO credential_columns
  SELECT split_part(l, E'\t', 1), split_part(l, E'\t', 2), split_part(l, E'\t', 3), split_part(l, E'\t', 4)
    FROM unnest(string_to_array(:'listdata', E'\n')) AS l WHERE btrim(l) <> '';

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
   WHERE action NOT IN ('null', 'value', 'random', 'strip-url', 'strip-url-path', 'empty-array', 'delete-rows', 'left') OR coalesce(btrim(why), '') = '';
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'dev-from-prod: credential list entries with an unknown action or no reason: %', bad; END IF;

  -- 2a'. The text actions (value, random, strip-url, strip-url-path) need a text column in the copy, empty-array an array; null and delete-rows fit any type.
  SELECT string_agg(l.table_name || '.' || l.column_name, ', ') INTO bad FROM credential_columns l
    JOIN information_schema.columns i ON i.table_schema = 'public' AND i.table_name = l.table_name AND i.column_name = l.column_name
   WHERE (l.action IN ('value', 'random', 'strip-url', 'strip-url-path') AND i.data_type <> 'text') OR (l.action = 'empty-array' AND i.data_type <> 'ARRAY');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'dev-from-prod: value, random and the strip-url actions need a text column, empty-array an array column: %', bad; END IF;

  -- 2b. Every credential-like column of the copy is on the list. The rule: the name holds encrypt, _enc at its end, cipher, secret,
  --     token, passw, private_key, key_material, wrapped_key, api_key, signing_key, salt, verifier, credential or slug, and is not a count of tokens (tokens, tokens_in,
  --     tokens_out, tokens_spent, or budget, chunk, input, output, prompt, completion, total, max or used before _tokens) and does not
  --     end in _hash, _id, _ids, _preview or _at.
  SELECT string_agg(cl.relname || '.' || a.attname, ', ' ORDER BY cl.relname, a.attname) INTO bad
    FROM pg_attribute a
    JOIN pg_class cl ON cl.oid = a.attrelid AND cl.relkind IN ('r', 'p')
    JOIN pg_namespace ns ON ns.oid = cl.relnamespace AND ns.nspname = 'public'
   WHERE a.attnum > 0 AND NOT a.attisdropped AND cl.relname <> '_prisma_migrations'
     AND a.attname ~* '(encrypt|_enc$|cipher|secret|token|passw|private_key|key_material|wrapped_key|api_key|signing_key|salt|verifier|credential|slug)'
     AND a.attname !~* '(_hash$|_id$|_ids$|_preview$|_at$|^tokens(_in|_out|_spent)?$|^(budget|chunk|input|output|prompt|completion|total|max|used)_tokens(_initial)?$)'
     AND NOT EXISTS (SELECT 1 FROM credential_columns l WHERE l.table_name = cl.relname AND l.column_name = a.attname);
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
      EXECUTE format('UPDATE public.%I SET %I = replace(gen_random_uuid()::text || gen_random_uuid()::text, ''-'', '''') WHERE %I IS NOT NULL', r.t, r.c, r.c);
    ELSIF r.a IN ('strip-url', 'strip-url-path') THEN
      -- An address keeps its scheme, host and port (strip-url-path) or its path too (strip-url); the user-info part, the query and the
      -- fragment go. A user-info part is read up to the end of the authority, which a /, ? or # ends. The result must then be a plain
      -- scheme-and-host form (a host name or bracketed address, a numeric port); anything else is not guessed at and becomes
      -- https://inert.invalid/. That covers an @ that could be user-info or query text, a user-info part holding / ? or #, leading
      -- whitespace and a scheme-less oddity. (An honest @ in a path, such as /@user, is kept where the path is kept.) Where the path is
      -- dropped, any @ the user-info strip did not consume also makes the address inert.
      EXECUTE format($f$UPDATE public.%1$I SET %2$I = CASE
          WHEN %2$I ~ '^(([A-Za-z][A-Za-z0-9+.-]*:)?//)?[^/]*@' AND %2$I !~ '^(([A-Za-z][A-Za-z0-9+.-]*:)?//)?[^/?#]*@' THEN 'https://inert.invalid/'
          WHEN %4$L = 'strip-url-path' AND %2$I ~ '@' AND %2$I !~ '^(([A-Za-z][A-Za-z0-9+.-]*:)?//)?[^/?#]*@[^@]*$' THEN 'https://inert.invalid/'
          WHEN (%3$s) !~ '^(([A-Za-z][A-Za-z0-9+.-]*:)?//)?([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]+)?(/|$)' THEN 'https://inert.invalid/'
          ELSE %3$s END WHERE %2$I IS NOT NULL$f$, r.t, r.c,
        CASE WHEN r.a = 'strip-url-path'
          THEN format($g$regexp_replace(regexp_replace(%1$I, '^(([A-Za-z][A-Za-z0-9+.-]*:)?//)?[^/?#]*@', '\1'), '^((([A-Za-z][A-Za-z0-9+.-]*:)?//)?[^/?#]*).*$', '\1')$g$, r.c)
          ELSE format($g$regexp_replace(regexp_replace(%1$I, '^(([A-Za-z][A-Za-z0-9+.-]*:)?//)?[^/?#]*@', '\1'), '[?#].*$', '')$g$, r.c) END,
        r.a);
    ELSIF r.a = 'empty-array' THEN
      EXECUTE format('UPDATE public.%I SET %I = ''{}'' WHERE %I IS NOT NULL', r.t, r.c, r.c);
    ELSE
      EXECUTE format('DELETE FROM public.%I', r.t);
    END IF;
  END LOOP;
END
$inert$;
