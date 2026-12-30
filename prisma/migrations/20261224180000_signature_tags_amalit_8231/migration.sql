-- #8231 (cor:dmo:130:01, cor:acl:140:07, :09): the signature payload tags also admit their `amalit-*` form. Expand only:
-- every CHECK below widens (the old `hadron-*` values stay), so no stored row fails it and no backfill runs. A stored row keeps
-- the tag it was signed with, because the verifier rebuilds the payload bytes from it. Nothing writes `amalit-*` yet (QYE B).
-- expand-safe: the previous image runs against this schema.
-- Only the six CHECKs are carried, each byte-identical to its block in prisma/signing-invariants.sql,
-- prisma/grant-signing-invariants.sql and prisma/grant-selection-signing-invariants.sql. The files' functions and triggers are NOT
-- re-applied: later migrations changed some of them (hadron_signing_now's pinned search path), and a replay would undo that.

ALTER TABLE signing_requests DROP CONSTRAINT IF EXISTS chk_signing_request_shape;
ALTER TABLE signing_requests ADD CONSTRAINT chk_signing_request_shape CHECK (
  state IS NOT NULL AND state IN ('open','completed','declined','expired','stale','withdrawn')
  AND approval_hash ~ '^[0-9a-f]{64}$'
  AND payload_version IN ('hadron-signature-v1','hadron-signature-v3','amalit-signature-v3')
  AND revision >= 1
  AND (requester_user_id IS NOT NULL OR requester_app_id IS NOT NULL)
  AND expires_at > created_at
  AND ((state = 'open') = (ended_at IS NULL))
  AND (ended_at IS NULL OR ended_at >= created_at)
);

ALTER TABLE node_signatures DROP CONSTRAINT IF EXISTS chk_node_signature_shape;
ALTER TABLE node_signatures ADD CONSTRAINT chk_node_signature_shape CHECK (
  approval_hash ~ '^[0-9a-f]{64}$'
  AND payload_version IN ('hadron-signature-v1','hadron-signature-v3','amalit-signature-v3')
  AND revision >= 1
  AND rp_id IS NOT NULL AND rp_id <> ''
  AND octet_length(authenticator_data) >= 37
  -- The assertion was made under the recorded RP ID: its rpIdHash is SHA-256(rp_id) (#10470).
  AND substring(authenticator_data FROM 1 FOR 32) = sha256(convert_to(rp_id, 'UTF8'))
  AND octet_length(client_data_json) > 0
  AND octet_length(signature) > 0
);

ALTER TABLE grant_signing_requests DROP CONSTRAINT IF EXISTS chk_grant_signing_request_shape;
ALTER TABLE grant_signing_requests ADD CONSTRAINT chk_grant_signing_request_shape CHECK (
  id ~ '^[A-Za-z0-9_-]{22}$'
  AND state IS NOT NULL AND state IN ('open','completed','declined','expired','stale','withdrawn')
  AND terms_hash ~ '^[0-9a-f]{64}$'
  AND payload_version IN ('hadron-grant-signature-v1','hadron-grant-selection-signature-v1','amalit-grant-signature-v1','amalit-grant-selection-signature-v1')
  -- #5001: the selection version belongs to a selection item and the one-grant version to a request with no selection.
  AND ((selection_id IS NULL) = (payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1')))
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
  AND payload_version IN ('hadron-grant-signature-v1','hadron-grant-selection-signature-v1','amalit-grant-signature-v1','amalit-grant-selection-signature-v1')
  -- #5001: a selection-version record names its touch record; a one-grant record never does.
  AND ((selection_signature_id IS NULL) = (payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1')))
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

ALTER TABLE grant_signing_selections DROP CONSTRAINT IF EXISTS chk_grant_signing_selection_shape;
ALTER TABLE grant_signing_selections ADD CONSTRAINT chk_grant_signing_selection_shape CHECK (
  id ~ '^[A-Za-z0-9_-]{22}$'
  AND state IS NOT NULL AND state IN ('open','completed','declined','expired','withdrawn')
  AND payload_version IN ('hadron-grant-selection-signature-v1','amalit-grant-selection-signature-v1')
  AND (requester_user_id IS NOT NULL OR requester_app_id IS NOT NULL)
  AND (requester_user_id IS NULL OR requester_user_id <> '')
  AND (requester_app_id IS NULL OR requester_app_id <> '')
  AND expires_at > created_at
  AND ((state = 'open') = (ended_at IS NULL))
  AND (ended_at IS NULL OR ended_at >= created_at)
);

ALTER TABLE grant_selection_signatures DROP CONSTRAINT IF EXISTS chk_grant_selection_signature_shape;
ALTER TABLE grant_selection_signatures ADD CONSTRAINT chk_grant_selection_signature_shape CHECK (
  payload_version IN ('hadron-grant-selection-signature-v1','amalit-grant-selection-signature-v1')
  AND signer_id <> ''
  AND jsonb_typeof(items) = 'array'
  AND jsonb_array_length(items) BETWEEN 1 AND 25
  AND rp_id IS NOT NULL AND rp_id <> ''
  AND octet_length(authenticator_data) >= 37
  AND substring(authenticator_data FROM 1 FOR 32) = sha256(convert_to(rp_id, 'UTF8'))
  AND octet_length(client_data_json) > 0
  AND octet_length(signature) > 0
);

-- #8231 (BLIND P2-1): with two accepted tags per version, an item request must carry its selection's tag. Checked when the
-- item is inserted, AFTER the row CHECKs so their refusals keep their own message (a touch record already requires it of every item it signs). A trigger, not a composite foreign key: an
-- unmodelled unique key is dropped by `prisma db push`. The selection's tag is immutable (the selection guard in
-- this file), so the tie cannot drift afterwards. A signature's tag is tied to its request's by the signature guards. A one-grant request has no selection_id and is not checked.
CREATE OR REPLACE FUNCTION hadron_grant_item_tag_matches_selection() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.selection_id IS NOT NULL
     AND NEW.payload_version IS DISTINCT FROM (SELECT s.payload_version FROM grant_signing_selections s WHERE s.id = NEW.selection_id) THEN
    RAISE EXCEPTION 'A selection item must carry its selection''s payload version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS grant_signing_request_selection_tag ON grant_signing_requests;
CREATE TRIGGER grant_signing_request_selection_tag AFTER INSERT ON grant_signing_requests
  FOR EACH ROW EXECUTE FUNCTION hadron_grant_item_tag_matches_selection();
