-- #7479 (item 11): validate the NOT VALID CHECK added by 20261222100000. No row written by the code can fail it (the writer
-- never wrote a refused-less task or App write, nor an operation-less accepted report; #7468 was served from 0.119.0 on), so
-- this is a check, not a repair. A row that does fail is data to read, not to crash-loop on: the migration then raises HDPRF
-- (boot marks it rolled back and serves) and names how many rows, for the production preflight to have shown first.
DO $$
DECLARE bad integer;
BEGIN
  SELECT count(*) INTO bad FROM host_key_uses
   WHERE cardinality(actions) > 1 AND refused_code IS NULL AND (
     actions && ARRAY['task_write', 'app_write']::text[] OR
     (actions && ARRAY['report', 'reset', 'checkpoint']::text[] AND operation_id IS NULL));
  IF bad > 0 THEN
    RAISE EXCEPTION 'host_key_uses: % rows of several actions break the #7479 rules; chk_host_key_uses_actions stays NOT VALID', bad
      USING ERRCODE = 'HDPRF';
  END IF;
END $$;
ALTER TABLE "host_key_uses" VALIDATE CONSTRAINT "chk_host_key_uses_actions";
