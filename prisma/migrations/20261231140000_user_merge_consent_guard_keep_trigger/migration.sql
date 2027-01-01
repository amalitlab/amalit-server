-- #9842 (follow-up of #9793, its BLIND F1; refs #9780, #5212). Re-creates the guard trigger on user_merge_consents only when its definition
-- differs from the one below (or it is missing or disabled), so a run that changes only the guard's function takes no ACCESS EXCLUSIVE
-- lock on the table: replacing the guard function alone carries a change of the guard's behaviour, because the trigger calls it by name.
-- The functions, their grants and the trigger's definition are those of 20261231130000_user_merge_consent_guard_freeze, unchanged.
-- No row is read or rewritten and no data can fail it, so there is no HDPRF preflight.
--
-- This text is the first version of this migration with its comments corrected (#9874: the lock-mode comment, and the stated absence of a
-- lock_timeout); no statement differs, so the previous image works against it exactly as it did against the first version.
-- expand-safe: the previous image works against this migration unchanged, because the guard, the record function and the trigger it
-- leaves are the ones that image already runs against (the same text, the same behaviour).
-- What stops working: nothing. On a database where 20261231130000 has applied, this migration replaces the two functions with their
-- own text and leaves the trigger in place.
--
-- The body below is shared verbatim with prisma/user-merge-record-invariants.sql (the whole file, as the migration before it did).

-- #5212 (cor:api:010:02, "The merge record is the only proof of a merge"): the one writer of `user_merges`, as an owner-owned
-- SECURITY DEFINER function, so a bare row pairing two live users cannot be forged by a session that only holds DML on the table.
-- Four triggers accept a `user_merges` row as proof (credit-ledger-invariants.sql, grant-invariants.sql,
-- content-validation-report-invariants.sql, and ai-model-price-invariants.sql when #5208 lands); this one change covers them all.
-- One source, shared verbatim with the newest migration that carries it, 20261231140000_user_merge_consent_guard_keep_trigger (the
-- earlier ones, 20261126070000_user_merge_record_function, 20261231060000_user_merge_consent_guard and
-- 20261231130000_user_merge_consent_guard_freeze, carry the text of their day;
-- src/modules/auth/test/migrations/userMergeRecord5212.test.ts and userMergeConsentGuard5212.test.ts pin the newest), applied by
-- post-push.sql and the test globalSetup.
--
-- It writes the row only under the conditions the merge itself creates in the calling transaction, so it is the merge's own step
-- and not a general insert door:
--   * source and target are two different users, both live (not soft-deleted);
--   * the target has not itself been merged away (it is not the source of a row; the primary key already refuses a second
--     merge of the same source);
--   * the consent proof it is given was consumed IN THIS TRANSACTION (the consent row's xmin is the current transaction's id)
--     for exactly this source and target. Every merge consumes one (consumeUserMergeConsent refuses without it).
-- On success it inserts the row and soft-deletes the source (deleted_at, deleted_by = merged_by), so a forged proof can only be
-- made by merging a live user away, which is visible and is no more than the application's own merge power. Any refusal raises and
-- writes nothing. It cannot stop a COMPLETE merge by a compromised serve credential; the contract step (REVOKE INSERT, UPDATE,
-- DELETE on user_merges from the serve role, and the verifier rule) is a separate change, after every running image calls this.
--
-- #5212 (the migration slice; the consent must mean something against a compromised serve credential). The serve role holds DML on
-- `user_merge_consents`, so without the pieces below it could INSERT a consent already consumed and call the function in the same
-- transaction, for any pair of live users. Now:
--   * a trigger on user_merge_consents refuses a row inserted with `consumed_at` set, stamps `created_at` from clock_timestamp() (an
--     approval counts only if its login is not older than created_at, so the clock after the caller's own statements, not the
--     transaction's start), moves `expires_at` with that stamp (#9780: the caller's expires_at - created_at is the lifetime it asks
--     for, counted from the stamp, so one INSERT is the whole write) and refuses any UPDATE that changes created_at, proof_hash,
--     source_user_id, target_user_id or requested_by, or that changes consumed_at once it is set (#9780: a spent consent stays spent, against UPDATE: a role with DML can still delete a spent row and insert a fresh one, which opens nothing, since user_merges refuses a second merge of a retired source);
--   * the function requires the consent's created_at to be earlier than this transaction's start (compared at the column's
--     precision: TIMESTAMP(3), UTC), so the consent was created by an EARLIER committed transaction;
--   * the function locks both user rows FOR UPDATE in id order itself (mergeUsers holds them already, in the same transaction). It
--     takes these locks BEFORE it validates anything (#9780: note only): a refused call has still waited for both rows, and a caller
--     that names two live users it cannot merge holds them until its transaction ends;
--   * merged_by must be the consent's requested_by, or its target when requested_by is the source (mergeUsers records the target
--     when the actor is the source). The source is never valid.
-- A forger then needs two committed transactions, each visible. It still does not stop a COMPLETE merge by a compromised serve
-- credential, which has the same power as the application's own merge. A data-only restore of consumed consents needs the usual
-- --disable-triggers (a full pg_dump restore creates the trigger after the data).
-- expand-safe: the previous image runs against this schema. Its merge creates the consent in one transaction and consumes it in a
-- later one (an administrator requests it, both accounts approve, then the merge executes), never both in one.
-- Schema-qualified and search_path-pinned on purpose: an unqualified name would resolve to a session TEMP table first (TEMP is
-- granted to PUBLIC), the SEC10 finding of #5083.
CREATE OR REPLACE FUNCTION public.hadron_record_user_merge(
  p_source text, p_target text, p_merged_by text, p_consent_hash text, p_consent_receipt jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_source IS NULL OR p_target IS NULL OR p_source = p_target THEN
    RAISE EXCEPTION 'user merge record refused: source and target must be two different users';
  END IF;
  -- Both user rows, in id order, held until the transaction ends: the merge's own locks are not relied on.
  PERFORM 1 FROM public.users u WHERE u.id IN (p_source, p_target) ORDER BY u.id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_source AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'user merge record refused: the source is missing or already retired';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_target AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'user merge record refused: the target is missing or retired';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_merges m WHERE m.source_user_id = p_target) THEN
    RAISE EXCEPTION 'user merge record refused: the target was itself merged away';
  END IF;
  IF p_consent_hash IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_merge_consents c
     WHERE c.proof_hash = p_consent_hash AND c.source_user_id = p_source AND c.target_user_id = p_target
       AND c.consumed_at IS NOT NULL AND c.xmin = pg_current_xact_id()::xid
  ) THEN
    RAISE EXCEPTION 'user merge record refused: no consent consumed by this transaction for this source and target';
  END IF;
  -- The consent was created by an EARLIER committed transaction: compared at created_at's precision (TIMESTAMP(3), UTC), so a row
  -- written by this transaction cannot pass when the clock rounds down.
  IF NOT EXISTS (
    SELECT 1 FROM public.user_merge_consents c
     WHERE c.proof_hash = p_consent_hash AND c.created_at < (transaction_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
  ) THEN
    RAISE EXCEPTION 'user merge record refused: the consent was not created by an earlier transaction';
  END IF;
  -- Whoever started the merge, or the target when the starter is the source (mergeUsers records the target then): exactly one value,
  -- and never the source.
  IF p_merged_by IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_merge_consents c
     WHERE c.proof_hash = p_consent_hash
       AND p_merged_by = CASE WHEN c.requested_by = p_source THEN p_target ELSE c.requested_by END
  ) THEN
    RAISE EXCEPTION 'user merge record refused: merged_by is not the one who started the merge';
  END IF;
  INSERT INTO public.user_merges (source_user_id, target_user_id, merged_by, consent_hash, consent_receipt)
  VALUES (p_source, p_target, p_merged_by, p_consent_hash, p_consent_receipt);
  UPDATE public.users
     SET deleted_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), deleted_by = p_merged_by,
         updated_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), updated_by = p_merged_by
   WHERE id = p_source;
  RETURN true;
END $$;
-- Callable only by the owner and the serve role: never PUBLIC (functions are executable by PUBLIC by default). The serve role's
-- permanent grant is in runtime-role.sql; this one covers a deployment that already has the default `hadron_app` role.
REVOKE ALL ON FUNCTION public.hadron_record_user_merge(text, text, text, text, jsonb) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hadron_app') THEN
    GRANT EXECUTE ON FUNCTION public.hadron_record_user_merge(text, text, text, text, jsonb) TO hadron_app;
  END IF;
END $$;

-- #5212: the guard on user_merge_consents (see the header). BEFORE INSERT: no row arrives consumed, and created_at is the clock at the
-- insert, whatever the caller wrote; expires_at moves by the same step, so the lifetime the caller wrote (expires_at - created_at) is
-- counted from the stamp. BEFORE UPDATE: the five columns that name a consent never change, and consumed_at never changes once set
-- (expires_at, the approvals and the scope still do, as the application writes them). Schema-qualified and search_path-pinned like the
-- function above (its catalog entry is pinned by userMergeConsentFollowups9780.test.ts).
-- Clock assumption (#9780, note): `::timestamp(3)` ROUNDS to the millisecond where date_trunc would cut, so a stamp can sit up to half a
-- millisecond before or after the instant it was read. That is safe because the function's "earlier transaction" test rounds the other
-- side the same way: a row the calling transaction wrote (written after the transaction began, so the start rounds to the same
-- millisecond or an earlier one) is never strictly earlier than that start, whichever way the clock rounds. It assumes the server clock
-- does not run backwards inside a transaction. Truncating one side and rounding the other would break this; change both or neither.
CREATE OR REPLACE FUNCTION public.hadron_user_merge_consent_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  stamp timestamp(3);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a merge consent is created unconsumed: it is consumed by the merge, in a later transaction' USING ERRCODE = '23514';
    END IF;
    stamp := (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3);
    IF NEW.expires_at IS NOT NULL AND NEW.created_at IS NOT NULL THEN
      NEW.expires_at := NEW.expires_at + (stamp - NEW.created_at);
    END IF;
    NEW.created_at := stamp;
    RETURN NEW;
  END IF;
  IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
    RAISE EXCEPTION 'a merge consent that is spent stays spent: its consumed_at never changes' USING ERRCODE = '23514';
  END IF;
  IF NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.proof_hash IS DISTINCT FROM OLD.proof_hash
     OR NEW.source_user_id IS DISTINCT FROM OLD.source_user_id OR NEW.target_user_id IS DISTINCT FROM OLD.target_user_id
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by THEN
    RAISE EXCEPTION 'a merge consent never changes its proof, its pair, its requester or its creation time' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
-- #9842: the trigger is re-created only when it is not already the one below. It calls the guard by name, so replacing the function
-- above is what changes the guard's behaviour; DROP TRIGGER takes an ACCESS EXCLUSIVE lock on user_merge_consents and CREATE TRIGGER a
-- SHARE ROW EXCLUSIVE one, so the pair holds ACCESS EXCLUSIVE until the migration's transaction ends, and one long open transaction on
-- the table would queue every consent write behind the boot. The re-create path sets no lock_timeout, on purpose: a timeout would turn
-- that wait into a failed boot with the migration rolled back, and a boot that is held up a while is the better of the two; the earlier
-- runs (20261231060000 and 20261231130000) wait for the lock the same way. Reading pg_trigger takes no lock on the table. The trigger is
-- kept only when every field that makes up its definition is the one the CREATE below writes: the function, ROW + BEFORE + INSERT +
-- UPDATE (tgtype 1 + 2 + 4 + 16 = 23) and nothing else, no column list, no WHEN clause, no arguments, and enabled (tgenabled 'O'): a
-- trigger switched off (DISABLE TRIGGER), or set to fire only in replica sessions (ENABLE REPLICA) or in every session (ENABLE ALWAYS),
-- is re-created as the CREATE writes it, so the guard stands exactly as this source defines it. BEFORE also rules out a constraint
-- trigger, an internal one and transition tables, which are AFTER only. Anything else, a missing trigger included, is dropped and created
-- as every earlier run did. The fields are compared rather than pg_get_triggerdef's text: the DDL stands only in the two EXECUTEs, which
-- is where the post-push inventory reads DDL inside a DO block (scripts/db/postPushInventory.mjs), and the field comparison does not
-- depend on the caller's search_path. userMergeConsentGuardKeepTrigger9842.test.ts holds one row per field.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.user_merge_consents'::regclass AND t.tgname = 'user_merge_consents_guard'
       AND t.tgfoid = 'public.hadron_user_merge_consent_guard()'::regprocedure
       AND t.tgtype = 23 AND t.tgenabled = 'O' AND t.tgnargs = 0 AND pg_catalog.cardinality(t.tgattr::int2[]) = 0 AND t.tgqual IS NULL
  ) THEN
    RETURN;
  END IF;
  EXECUTE $ddl$DROP TRIGGER IF EXISTS user_merge_consents_guard ON public.user_merge_consents$ddl$;
  EXECUTE $ddl$CREATE TRIGGER user_merge_consents_guard BEFORE INSERT OR UPDATE ON public.user_merge_consents FOR EACH ROW EXECUTE FUNCTION public.hadron_user_merge_consent_guard()$ddl$;
END $$;
