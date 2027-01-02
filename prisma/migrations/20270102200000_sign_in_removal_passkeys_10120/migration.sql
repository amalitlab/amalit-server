-- amalit-server#10120 (cor:aut:040:08 Exceptions, S14/S15): support removes the lost passkeys of someone who lost every one of
-- them. It reuses #9907's record, so this migration only teaches the record the new request:
-- - `provider` may be 'passkey' (the account's passkeys, not a provider sign-in);
-- - five drop codes: STRONG_SIGN_IN_PRESENT, NO_PASSKEYS, PASSKEY_USED, PASSKEY_REGISTERED, TARGET_IS_ADMIN;
-- - `removed_passkey_ids`, on an `applied` passkey row and nowhere else: which passkeys the job revoked, so the record says it.
-- Expand-safe: a nullable column and a CHECK that is a superset of the one in place for every row the previous image writes (it
-- writes no 'passkey' provider, no new code and no list, and an `applied` row of a provider sign-in has a NULL list, as the
-- check requires). The notice job and the resolvers of the previous image would not know a passkey request (the old notice text
-- says "A sign-in"; a rolled-back image has no public name for it), so the door is not switched on for people until the portal serves
-- it and the rollout is done. A 'passkey' request exists only once this image serves the door, so the previous image's takes-effect job,
-- running beside it during a deploy, cannot meet one before the seven days are over. The statements below are this migration's
-- part of prisma/sign-in-removal-invariants.sql, copied verbatim; no existing row can fail the check.
ALTER TABLE "sign_in_removal_events" ADD COLUMN "removed_passkey_ids" TEXT[];

ALTER TABLE sign_in_removal_events DROP CONSTRAINT IF EXISTS chk_sign_in_removal_event_shape;
ALTER TABLE sign_in_removal_events ADD CONSTRAINT chk_sign_in_removal_event_shape CHECK (
  kind IN ('requested', 'stopped', 'applied', 'dropped')
  AND provider IN ('apple', 'google', 'github', 'passkey')
  AND actor_kind IN ('administrator', 'account', 'system')
  AND (actor_user_id IS NULL) = (actor_kind = 'system')
  AND (kind = 'requested') = (reason IS NOT NULL)
  AND (kind = 'requested') = (effective_at IS NOT NULL)
  AND (kind = 'dropped') = (drop_code IS NOT NULL)
  AND (reason IS NULL OR (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 1000))
  AND (drop_code IS NULL OR drop_code IN ('SIGN_IN_GONE', 'NO_OTHER_WAY_IN', 'ACCOUNT_SUSPENDED', 'ACCOUNT_GONE', 'ACCOUNT_MERGED', 'NOTICE_NOT_DELIVERED', 'REQUESTER_NOT_ADMIN', 'STRONG_SIGN_IN_PRESENT', 'NO_PASSKEYS', 'PASSKEY_USED', 'PASSKEY_REGISTERED', 'TARGET_IS_ADMIN'))
  AND (kind NOT IN ('applied', 'dropped') OR actor_kind = 'system')
  AND (kind <> 'requested' OR actor_kind = 'administrator')
  AND (kind <> 'stopped' OR actor_kind IN ('administrator', 'account'))
  AND (kind = 'applied' AND provider = 'passkey') = (removed_passkey_ids IS NOT NULL)
  AND (removed_passkey_ids IS NULL OR cardinality(removed_passkey_ids) > 0)
);
