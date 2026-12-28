-- amalit-server#8365 item 2 (cor:acl:140:09 "Version 2: a nonce for each attempt"; QAAP = B): grant signature payload v2,
-- `amalit-grant-signature-v2`, whose bytes carry `attempt <nonce>`, the GRANT_SIGN ceremony's id. A v2 record keeps that nonce in
-- grant_signatures.attempt_nonce so a verifier rebuilds the bytes from the record alone.
--
-- expand-safe: the previous image runs against this schema. The column is nullable with no default (no table rewrite); the old
-- image never reads it and writes only v1 records, which the CHECK requires to have no nonce. The two CHECKs only widen for v2 and
-- add the nonce rule, so no stored row fails them (every stored record is v1 with no nonce) and no backfill runs. Validating them
-- scans each table once.
-- Only the two CHECKs are carried, each byte-identical to its block in prisma/grant-signing-invariants.sql (pinned by
-- src/modules/platform/test/integration/grantSigning3649.test.ts). The file's functions and triggers are NOT re-applied.
--
-- NOT here: ending open v1 requests stale (#8365 data step). It waits on QALP (Holger) and, if built, runs only after every
-- image that creates v1 requests has stopped (contract: depends on the deploy that ships this migration).

ALTER TABLE grant_signatures ADD COLUMN IF NOT EXISTS attempt_nonce text;

ALTER TABLE grant_signing_requests DROP CONSTRAINT IF EXISTS chk_grant_signing_request_shape;
ALTER TABLE grant_signing_requests ADD CONSTRAINT chk_grant_signing_request_shape CHECK (
  id ~ '^[A-Za-z0-9_-]{22}$'
  AND state IS NOT NULL AND state IN ('open','completed','declined','expired','stale','withdrawn')
  AND terms_hash ~ '^[0-9a-f]{64}$'
  AND payload_version IN ('hadron-grant-signature-v1','hadron-grant-selection-signature-v1','amalit-grant-signature-v1','amalit-grant-selection-signature-v1','amalit-grant-signature-v2')
  -- #5001: the selection version belongs to a selection item and the one-grant version to a request with no selection.
  AND ((selection_id IS NULL) = (payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1','amalit-grant-signature-v2')))
  AND ((selection_id IS NULL) = (position_in_selection IS NULL))
  AND (position_in_selection IS NULL OR position_in_selection >= 0)
  AND version >= 1
  AND (requester_user_id IS NOT NULL OR requester_app_id IS NOT NULL)
  AND (requester_user_id IS NULL OR requester_user_id <> '')
  AND (requester_app_id IS NULL OR requester_app_id <> '')
  AND expires_at > created_at
  AND ((state = 'open') = (ended_at IS NULL))
  AND (ended_at IS NULL OR ended_at >= created_at)
);

ALTER TABLE grant_signatures DROP CONSTRAINT IF EXISTS chk_grant_signature_shape;
ALTER TABLE grant_signatures ADD CONSTRAINT chk_grant_signature_shape CHECK (
  terms_hash ~ '^[0-9a-f]{64}$'
  AND payload_version IN ('hadron-grant-signature-v1','hadron-grant-selection-signature-v1','amalit-grant-signature-v1','amalit-grant-selection-signature-v1','amalit-grant-signature-v2')
  -- #5001: a selection-version record names its touch record; a one-grant record never does.
  AND ((selection_signature_id IS NULL) = (payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1','amalit-grant-signature-v2')))
  -- #8365 (cor:acl:140:09 v2): a v2 record keeps its attempt's nonce, the signing ceremony's id; no other record has one.
  AND ((attempt_nonce IS NOT NULL) = (payload_version = 'amalit-grant-signature-v2'))
  AND (attempt_nonce IS NULL OR attempt_nonce ~ '^[A-Za-z0-9_-]{43}$')
  AND version >= 1
  AND holder_kind IN ('user','agent','worker','app')
  AND holder_id <> ''
  AND signer_id <> ''
  AND rp_id IS NOT NULL AND rp_id <> ''
  AND octet_length(authenticator_data) >= 37
  -- The assertion was made under the recorded RP ID: its rpIdHash is SHA-256(rp_id).
  AND substring(authenticator_data FROM 1 FOR 32) = sha256(convert_to(rp_id, 'UTF8'))
  AND octet_length(client_data_json) > 0
  AND octet_length(signature) > 0
);
