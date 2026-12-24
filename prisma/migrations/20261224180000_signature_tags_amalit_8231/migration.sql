-- #8231 (cor:dmo:130:01, cor:acl:140:07, :09): the signature payload tags also admit their `amalit-*` form. Expand only:
-- every CHECK below widens (the old `hadron-*` values stay), so no stored row fails it and no backfill runs. A stored row keeps
-- the tag it was signed with, because the verifier rebuilds the payload bytes from it. Nothing writes `amalit-*` yet (QYE B).
-- expand-safe: the previous image runs against this schema.
-- The three invariants files are appended whole, in dependency order (node signing, grant signing, grant selection), each
-- byte-identical to its source file under prisma/. Every statement in them is re-runnable.

-- #1632 / cor:dmo:130 (S2b-1): signing requests and append-only signature records.
-- One source of SQL (conventions:append-only-table-trigger): included by
-- post-push.sql, applied by globalSetup, and appended byte-identical to the
-- migration. Every timestamp here comes from the DB clock: clock_timestamp(),
-- not CURRENT_TIMESTAMP, because an edit queued behind a completion's node lock
-- must get a LATER time than the signature it waited for.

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

-- The DB clock, as the naive-UTC timestamp(3) Prisma maps DateTime to.
CREATE OR REPLACE FUNCTION hadron_signing_now() RETURNS timestamp(3)
LANGUAGE sql VOLATILE AS $$ SELECT (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) $$;

-- Ends every open request of the given nodes: expired (at its deadline) when its
-- lifetime has already passed, otherwise stale (now). Used by the two content
-- and encryption triggers below.
CREATE OR REPLACE FUNCTION hadron_end_open_signing_requests(p_node_ids text[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE platform_now timestamp(3) := hadron_signing_now();
BEGIN
  UPDATE signing_requests SET state = 'expired'
   WHERE node_id = ANY(p_node_ids) AND state = 'open' AND expires_at <= platform_now;
  UPDATE signing_requests SET state = 'stale'
   WHERE node_id = ANY(p_node_ids) AND state = 'open';
END $$;

-- Requests: pinned fields immutable, one end, DB-clock times, deleted only with
-- their node (the FK cascade fires after the node row is gone).
CREATE OR REPLACE FUNCTION hadron_guard_signing_request() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE platform_now timestamp(3) := hadron_signing_now();
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM nodes WHERE id = OLD.node_id) THEN
      RAISE EXCEPTION 'Signing requests are kept for the node''s lifetime' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state IS DISTINCT FROM 'open' OR NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'A signing request begins open' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM nodes n JOIN memories m ON m.id = n.memory_id
                WHERE n.id = NEW.node_id AND m.is_encrypted) THEN
      RAISE EXCEPTION 'Signing is not applicable to encrypted memories' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := platform_now;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF ROW(NEW.id, NEW.node_id, NEW.revision, NEW.approval_hash, NEW.payload_version, NEW.named_signer_id,
         NEW.requester_user_id, NEW.requester_app_id, NEW.requester_worker_id, NEW.requester_session_id,
         NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.node_id, OLD.revision, OLD.approval_hash, OLD.payload_version, OLD.named_signer_id,
         OLD.requester_user_id, OLD.requester_app_id, OLD.requester_worker_id, OLD.requester_session_id,
         OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'A signing request''s pinned fields are immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state <> 'open' THEN
    RAISE EXCEPTION 'A signing request ends exactly once' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'open' THEN
    IF NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'An open signing request has no end time' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state = 'expired' THEN
    IF platform_now < OLD.expires_at THEN
      RAISE EXCEPTION 'A signing request expires only once its lifetime has passed' USING ERRCODE = '23514';
    END IF;
    NEW.ended_at := OLD.expires_at;
    RETURN NEW;
  END IF;
  IF platform_now >= OLD.expires_at THEN
    -- A system-driven stale end that loses the race with the deadline is, in
    -- truth, an expiry at the deadline. A person's end (withdraw, decline,
    -- complete) is refused instead; the caller re-reads and reports the expiry.
    IF NEW.state = 'stale' THEN
      NEW.state := 'expired';
      NEW.ended_at := OLD.expires_at;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An expired signing request cannot end any other way' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'completed' AND NOT EXISTS (SELECT 1 FROM node_signatures WHERE signing_request_id = NEW.id) THEN
    RAISE EXCEPTION 'A signing request completes only with its signature record' USING ERRCODE = '23514';
  END IF;
  NEW.ended_at := platform_now;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS signing_request_guard ON signing_requests;
CREATE TRIGGER signing_request_guard BEFORE INSERT OR UPDATE OR DELETE ON signing_requests
FOR EACH ROW EXECUTE FUNCTION hadron_guard_signing_request();

-- Signature records: insert-only against an open, unexpired request whose pins
-- they repeat, by the named signer (if any) with their own unrevoked passkey;
-- never updated; deleted only with their node.
CREATE OR REPLACE FUNCTION hadron_guard_node_signature() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  platform_now timestamp(3) := hadron_signing_now();
  req signing_requests%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM nodes WHERE id = OLD.node_id) THEN
      RAISE EXCEPTION 'Signature records are never deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Signature records are append-only' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO req FROM signing_requests WHERE id = NEW.signing_request_id FOR UPDATE;
  IF NOT FOUND OR req.state <> 'open' OR platform_now >= req.expires_at THEN
    RAISE EXCEPTION 'A signature needs an open signing request' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.node_id, NEW.revision, NEW.approval_hash, NEW.payload_version)
     IS DISTINCT FROM ROW(req.node_id, req.revision, req.approval_hash, req.payload_version) THEN
    RAISE EXCEPTION 'A signature must sign exactly what its request pinned' USING ERRCODE = '23514';
  END IF;
  IF req.named_signer_id IS NOT NULL AND NEW.signer_id IS DISTINCT FROM req.named_signer_id THEN
    RAISE EXCEPTION 'Only the named signer may sign this request' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM passkey_credentials
                  WHERE id = NEW.passkey_credential_id AND owner_id = NEW.signer_id AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'A signature needs the signer''s own unrevoked passkey' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM nodes n JOIN memories m ON m.id = n.memory_id
              WHERE n.id = NEW.node_id AND m.is_encrypted) THEN
    RAISE EXCEPTION 'Signing is not applicable to encrypted memories' USING ERRCODE = '23514';
  END IF;
  NEW.verified_at := platform_now;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS node_signature_guard ON node_signatures;
CREATE TRIGGER node_signature_guard BEFORE INSERT OR UPDATE OR DELETE ON node_signatures
FOR EACH ROW EXECUTE FUNCTION hadron_guard_node_signature();

-- The content-change marker, and staleness (#10015): only a change to title
-- (name), abstract or content moves nodes.content_changed_at and ends the
-- node's open requests. Any other write to the marker is reverted, so
-- application code cannot set or rewind it. A node moving into an encrypted
-- memory ends its open requests stale too (#10017; refused until E2, guarded
-- now so E2 cannot forget it). Column-scoped, so ordinary writes (tags,
-- properties, operational fields) never pay for the comparison.
CREATE OR REPLACE FUNCTION hadron_node_content_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.content_changed_at := NULL;
    RETURN NEW;
  END IF;
  IF ROW(NEW.name, NEW.abstract, NEW.content) IS DISTINCT FROM ROW(OLD.name, OLD.abstract, OLD.content) THEN
    NEW.content_changed_at := hadron_signing_now();
    PERFORM hadron_end_open_signing_requests(ARRAY[NEW.id]);
  ELSE
    NEW.content_changed_at := OLD.content_changed_at;
  END IF;
  IF NEW.memory_id IS DISTINCT FROM OLD.memory_id
     AND EXISTS (SELECT 1 FROM memories WHERE id = NEW.memory_id AND is_encrypted) THEN
    PERFORM hadron_end_open_signing_requests(ARRAY[NEW.id]);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS node_content_change_insert ON nodes;
CREATE TRIGGER node_content_change_insert BEFORE INSERT ON nodes
FOR EACH ROW EXECUTE FUNCTION hadron_node_content_change();
DROP TRIGGER IF EXISTS node_content_change ON nodes;
CREATE TRIGGER node_content_change BEFORE UPDATE OF name, abstract, content, content_changed_at, memory_id ON nodes
FOR EACH ROW EXECUTE FUNCTION hadron_node_content_change();

-- A node entering an encrypted memory ends its open requests stale (#10017).
-- Moving in is refused today (E2), so the live route is encrypting the memory
-- in place.
CREATE OR REPLACE FUNCTION hadron_memory_encrypted_signing() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_encrypted AND NOT OLD.is_encrypted THEN
    PERFORM hadron_end_open_signing_requests(ARRAY(
      SELECT DISTINCT sr.node_id FROM signing_requests sr JOIN nodes n ON n.id = sr.node_id
       WHERE n.memory_id = NEW.id AND sr.state = 'open'));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS memory_encrypted_signing ON memories;
CREATE TRIGGER memory_encrypted_signing AFTER UPDATE OF is_encrypted ON memories
FOR EACH ROW EXECUTE FUNCTION hadron_memory_encrypted_signing();

-- #2973 C1 (cor:dmo:130:09, gate hold 6749839869 / 6750325233) — the at-signing
-- eligibility stamp. Five nullable columns on node_signatures, all NULL together on
-- rows written before the stamp existed (the WATERMARK: the ceremony writes the stamp
-- atomically with every signature from this change on, and the rows are append-only,
-- so no code path can produce an unstamped row after deploy). A NULL-stamp row's
-- at-signing authority is unverifiable by construction and never counts: cor:dmo:130:09
-- rev 9 (Holger's R11 ruling, 2026-11-09) makes that the LAW, not a migration fence --
-- such a row keeps its visible state but counts toward no requirement, whatever its
-- signer's authority was then or is now, and the node is signed again. A pre-stamp
-- binary against this schema (or a rollback to one) writes exactly these rows: the
-- columns are nullable so those writes succeed, and the law disposes of them.
--
-- ceremony_stamp: HMAC-SHA256 over the length-prefixed canonical stamp input under a
--   retained registry key (stamp_signing_keys), binding the row's own identity fields
--   (node, request, signer, credential, revision, approval hash) to what the
--   completion attested: the memory at signing, and — when the signer also passed the
--   shared manager gates — WHICH Agent or App they managed (the manager grade). A
--   writer-only signature stamps the trio without the owner pair: admission is never
--   narrowed (cor:dmo:130:02; Xylon #92967), it just does not count for
--   `compiled-boot-prompt`.
ALTER TABLE node_signatures
  ADD COLUMN IF NOT EXISTS ceremony_stamp bytea NULL,
  ADD COLUMN IF NOT EXISTS stamp_key_id integer NULL,
  ADD COLUMN IF NOT EXISTS stamp_memory_id text NULL,
  ADD COLUMN IF NOT EXISTS stamp_owner_kind text NULL,
  ADD COLUMN IF NOT EXISTS stamp_owner_id text NULL;
ALTER TABLE node_signatures DROP CONSTRAINT IF EXISTS chk_node_signature_stamp;
-- The whole expression is required to BE true (IS TRUE): a NULL verdict rejects, it does
-- not pass. Without the pin, the half owner pair (kind NULL, id named) made the owner
-- disjunction evaluate SQL NULL and the CHECK accepted the manager-pair shape — a
-- truth-table hole, no counting bypass (Anne D2, delta review of 77c9fda8).
ALTER TABLE node_signatures ADD CONSTRAINT chk_node_signature_stamp CHECK (
  (
    (ceremony_stamp IS NULL AND stamp_key_id IS NULL AND stamp_memory_id IS NULL
     AND stamp_owner_kind IS NULL AND stamp_owner_id IS NULL)
    OR (ceremony_stamp IS NOT NULL
        AND stamp_key_id IS NOT NULL AND stamp_key_id >= 1
        AND stamp_memory_id IS NOT NULL AND stamp_memory_id <> ''
        AND octet_length(ceremony_stamp) = 32
        AND ((stamp_owner_kind IS NULL AND stamp_owner_id IS NULL)
             OR (stamp_owner_kind IN ('AGENT','APP')
                 AND stamp_owner_id IS NOT NULL AND stamp_owner_id <> '')))
  ) IS TRUE
);

-- The retained versioned registry of stamp HMAC keys. Random purpose-scoped 32-byte
-- keys (never derived from HADRON_ENCRYPTION_KEY), stored wrapped with AAD
-- 'hadron:stamp-key:v1:<id>' (a ciphertext planted from any other tokenCrypto use
-- fails its GCM tag and the row is unusable — Rico #92969 §1). Rotating the root
-- re-wraps rows, never invalidates them; verification keys are retained forever.
-- Minting uses the newest unretired key; nothing in PR1 retires (no ops surface).
CREATE TABLE IF NOT EXISTS stamp_signing_keys (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  key_material text NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
  retired_at timestamp(3) NULL
);
ALTER TABLE stamp_signing_keys DROP CONSTRAINT IF EXISTS chk_stamp_signing_key_shape;
ALTER TABLE stamp_signing_keys ADD CONSTRAINT chk_stamp_signing_key_shape CHECK (
  key_material <> ''
);
-- The FK's name is Prisma's derived default (schema.prisma cannot name relations' FKs, so a
-- hand-chosen name reads as drift in the smoke check's migrate diff).
ALTER TABLE node_signatures DROP CONSTRAINT IF EXISTS node_signatures_stamp_key_id_fkey;
ALTER TABLE node_signatures ADD CONSTRAINT node_signatures_stamp_key_id_fkey
  FOREIGN KEY (stamp_key_id) REFERENCES stamp_signing_keys(id)
  ON DELETE RESTRICT ON UPDATE RESTRICT;
-- #3649 slice B (cor:acl:140:07, :09; the node-signing mirror cor:dmo:130:03): grant signing requests and append-only grant
-- signature records. One source of SQL (conventions:append-only-table-trigger): included by post-push.sql and appended
-- byte-identical to the newest migration that carries it, 20261110010200_grant_signing_rebase (slice C; slice B's
-- 20261109200000_grant_signing carried it first; pinned by src/lib/signing/grantSigning3649.test.ts). Every timestamp
-- is the DB clock (hadron_signing_now(), prisma/signing-invariants.sql), so a write queued behind a lock gets a later time than
-- the one it waited for.
--
-- ONE grant per request (gate selection 1). #5001: a request may also be one ITEM of a selection
-- (selection_id and position_in_selection set, payload_version the selection's; prisma/grant-selection-signing-invariants.sql). No signer is named (ruling 0255, item 12). A request
-- begins open on a PENDING grant (never activated, revoked or left by its holder) at the grant's current version, and ends
-- exactly once. A record is inserted only against an open, unexpired request whose pins it repeats, by its signer's own
-- unrevoked passkey, on a grant that is still pending, naming the grant's holder as signed; it is never updated. Both are
-- deleted only with their grant (the ON DELETE CASCADE of the grant's hard delete, which only an App's hard delete allows).
-- TRUNCATE fires no row trigger; it is the TEST-ONLY cleanup path (src/test/helpers.ts cleanDb).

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

-- Ends every open request of one grant: expired (at its deadline) when its lifetime has already passed, otherwise stale (now).
CREATE OR REPLACE FUNCTION hadron_end_open_grant_signing_requests(p_grant_id text) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE platform_now timestamp(3) := hadron_signing_now();
BEGIN
  UPDATE grant_signing_requests SET state = 'expired'
   WHERE grant_id = p_grant_id AND state = 'open' AND expires_at <= platform_now;
  UPDATE grant_signing_requests SET state = 'stale'
   WHERE grant_id = p_grant_id AND state = 'open';
END $$;

-- Requests: begin open on a pending grant at its version, pinned fields immutable, one end, DB-clock times, deleted only with
-- their grant (the FK cascade fires after the grant row is gone), or with their App: an App's hard delete reaches a request by two
-- cascades (App to grants, App to selections to items), and which fires first is not ours to rely on, so a request or signature whose
-- grant's App is already gone may go too.
CREATE OR REPLACE FUNCTION hadron_guard_grant_signing_request() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  platform_now timestamp(3) := hadron_signing_now();
  lifetime interval;
  sel grant_signing_selections%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM grants gr JOIN apps ap ON ap.id = gr.app_id WHERE gr.id = OLD.grant_id) THEN
      RAISE EXCEPTION 'Grant signing requests are kept for the grant''s lifetime' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state IS DISTINCT FROM 'open' OR NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'A grant signing request begins open' USING ERRCODE = '23514';
    END IF;
    -- FOR SHARE: a revocation or a holder's departure that updates the grant waits for this insert, and its stale trigger then
    -- sees the request; one that committed first is seen here (the lock re-reads the newest row).
    PERFORM 1 FROM grants g
      WHERE g.id = NEW.grant_id AND g.version = NEW.version
        AND g.activated_at IS NULL AND g.revoked_at IS NULL AND g.holder_departed_at IS NULL
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'A grant signing request needs a pending grant at its current version' USING ERRCODE = '23514';
    END IF;
    -- Re-read after the lock: an insert that waited behind a grant writer begins when it actually could, and keeps the
    -- lifetime its inserter asked for (#3649 slice C, NP-2): the deadline moves with the start. The inserter states both times
    -- from ONE clock read (or leaves created_at to its default); the lifetime is their difference, taken before the wait.
    lifetime := NEW.expires_at - NEW.created_at;
    platform_now := hadron_signing_now();
    NEW.created_at := platform_now;
    NEW.expires_at := platform_now + lifetime;
    IF NEW.selection_id IS NOT NULL THEN
      -- #5001: an item belongs to an open selection of the grant's own App and ends at the selection's deadline, so the one
      -- touch and its items expire together. The selection is read after the grant lock (grant, then selection: the lock order).
      SELECT * INTO sel FROM grant_signing_selections WHERE id = NEW.selection_id FOR SHARE;
      IF NOT FOUND OR sel.state <> 'open' OR platform_now >= sel.expires_at
         OR NOT EXISTS (SELECT 1 FROM grants g WHERE g.id = NEW.grant_id AND g.app_id = sel.app_id) THEN
        RAISE EXCEPTION 'A selection item needs an open selection of the grant''s own App' USING ERRCODE = '23514';
      END IF;
      NEW.expires_at := sel.expires_at;
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF ROW(NEW.id, NEW.grant_id, NEW.version, NEW.terms_hash, NEW.payload_version,
         NEW.requester_user_id, NEW.requester_app_id, NEW.requester_worker_id, NEW.requester_session_id,
         NEW.created_at, NEW.expires_at, NEW.selection_id, NEW.position_in_selection)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.grant_id, OLD.version, OLD.terms_hash, OLD.payload_version,
         OLD.requester_user_id, OLD.requester_app_id, OLD.requester_worker_id, OLD.requester_session_id,
         OLD.created_at, OLD.expires_at, OLD.selection_id, OLD.position_in_selection) THEN
    RAISE EXCEPTION 'A grant signing request''s pinned fields are immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state <> 'open' THEN
    RAISE EXCEPTION 'A grant signing request ends exactly once' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'open' THEN
    IF NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'An open grant signing request has no end time' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state = 'expired' THEN
    IF platform_now < OLD.expires_at THEN
      RAISE EXCEPTION 'A grant signing request expires only once its lifetime has passed' USING ERRCODE = '23514';
    END IF;
    NEW.ended_at := OLD.expires_at;
    RETURN NEW;
  END IF;
  IF platform_now >= OLD.expires_at THEN
    -- A system-driven stale end that loses the race with the deadline is, in truth, an expiry at the deadline. A person's end
    -- (withdraw, decline, complete) is refused instead; the caller re-reads and reports the expiry.
    IF NEW.state = 'stale' THEN
      NEW.state := 'expired';
      NEW.ended_at := OLD.expires_at;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'An expired grant signing request cannot end any other way' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'completed' AND NOT EXISTS (SELECT 1 FROM grant_signatures WHERE signing_request_id = NEW.id) THEN
    RAISE EXCEPTION 'A grant signing request completes only with its signature record' USING ERRCODE = '23514';
  END IF;
  NEW.ended_at := platform_now;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS grant_signing_request_guard ON grant_signing_requests;
CREATE TRIGGER grant_signing_request_guard BEFORE INSERT OR UPDATE OR DELETE ON grant_signing_requests
FOR EACH ROW EXECUTE FUNCTION hadron_guard_grant_signing_request();

-- Records: insert-only against an open, unexpired request whose pins they repeat, by the signer's own unrevoked passkey, on a
-- grant still pending, naming the grant's holder as it is at signing; never updated; deleted only with their grant.
CREATE OR REPLACE FUNCTION hadron_guard_grant_signature() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  -- Read only after both locks below: a clock sampled before a wait would judge a deadline that passed during it as unpassed.
  platform_now timestamp(3);
  req grant_signing_requests%ROWTYPE;
  g grants%ROWTYPE;
  touch grant_selection_signatures%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM grants gr JOIN apps ap ON ap.id = gr.app_id WHERE gr.id = OLD.grant_id) THEN
      RAISE EXCEPTION 'Grant signature records are never deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Grant signature records are append-only' USING ERRCODE = '23514';
  END IF;
  -- The grant row first, then the request: the lock order every grant signing writer takes.
  SELECT * INTO g FROM grants WHERE id = NEW.grant_id FOR SHARE;
  SELECT * INTO req FROM grant_signing_requests WHERE id = NEW.signing_request_id FOR UPDATE;
  platform_now := hadron_signing_now();
  IF NOT FOUND OR req.state <> 'open' OR platform_now >= req.expires_at THEN
    RAISE EXCEPTION 'A grant signature needs an open signing request' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.grant_id, NEW.version, NEW.terms_hash, NEW.payload_version)
     IS DISTINCT FROM ROW(req.grant_id, req.version, req.terms_hash, req.payload_version) THEN
    RAISE EXCEPTION 'A grant signature must sign exactly what its request pinned' USING ERRCODE = '23514';
  END IF;
  IF g.id IS NULL OR g.version <> NEW.version
     OR g.activated_at IS NOT NULL OR g.revoked_at IS NOT NULL OR g.holder_departed_at IS NOT NULL THEN
    RAISE EXCEPTION 'A grant signature needs a pending grant at its signed version' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.holder_kind, NEW.holder_id) IS DISTINCT FROM ROW(
       CASE WHEN g.user_id IS NOT NULL THEN 'user' WHEN g.agent_id IS NOT NULL THEN 'agent'
            WHEN g.worker_id IS NOT NULL THEN 'worker' ELSE 'app' END,
       COALESCE(g.user_id, g.agent_id, g.worker_id, g.grantee_app_id)) THEN
    RAISE EXCEPTION 'A grant signature must name the grant''s holder' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM passkey_credentials
                  WHERE id = NEW.passkey_credential_id AND owner_id = NEW.signer_id AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'A grant signature needs the signer''s own unrevoked passkey' USING ERRCODE = '23514';
  END IF;
  IF NEW.selection_signature_id IS NOT NULL THEN
    -- #5001: a selection item's record repeats its touch record (signer, passkey, RP and assertion bytes) and its item must be
    -- one of the items that touch signed, by grant id, version and terms hash. The touch record is read, never locked here:
    -- its own insert took the selection's lock, and the caller holds the item's request.
    SELECT * INTO touch FROM grant_selection_signatures WHERE id = NEW.selection_signature_id;
    IF NOT FOUND OR touch.selection_id IS DISTINCT FROM req.selection_id
       OR ROW(NEW.signer_id, NEW.passkey_credential_id, NEW.rp_id, NEW.authenticator_data, NEW.client_data_json, NEW.signature)
          IS DISTINCT FROM ROW(touch.signer_id, touch.passkey_credential_id, touch.rp_id, touch.authenticator_data, touch.client_data_json, touch.signature)
       OR NOT (touch.items @> jsonb_build_array(jsonb_build_object('grantId', NEW.grant_id, 'version', NEW.version, 'termsHash', NEW.terms_hash))) THEN
      RAISE EXCEPTION 'A selection grant signature must be one of the items its touch record signed' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.verified_at := platform_now;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS grant_signature_guard ON grant_signatures;
CREATE TRIGGER grant_signature_guard BEFORE INSERT OR UPDATE OR DELETE ON grant_signatures
FOR EACH ROW EXECUTE FUNCTION hadron_guard_grant_signature();

-- Staleness: a grant that is revoked, whose holder goes, or whose version or terms move (a user merge moving the holder link
-- among them) ends its open requests, so no request can complete over terms the person was not shown. Activation ends them
-- too (#3649 slice C, slice B design choice 6): the completion marks its OWN request completed before it activates, so only
-- the others are still open. Column-scoped, so the issuer-erasure move never pays for it.
CREATE OR REPLACE FUNCTION hadron_grant_signing_stale() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF ROW(NEW.version, NEW.revoked_at, NEW.holder_departed_at, NEW.activated_at, NEW.app_id, NEW.user_id, NEW.agent_id, NEW.worker_id,
         NEW.grantee_app_id, NEW.action, NEW.action_values, NEW.starts_at, NEW.expires_at, NEW.max_uses, NEW.reason)
     IS DISTINCT FROM
     ROW(OLD.version, OLD.revoked_at, OLD.holder_departed_at, OLD.activated_at, OLD.app_id, OLD.user_id, OLD.agent_id, OLD.worker_id,
         OLD.grantee_app_id, OLD.action, OLD.action_values, OLD.starts_at, OLD.expires_at, OLD.max_uses, OLD.reason) THEN
    PERFORM hadron_end_open_grant_signing_requests(NEW.id);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS grant_signing_stale ON grants;
CREATE TRIGGER grant_signing_stale AFTER UPDATE OF version, revoked_at, holder_departed_at, activated_at, app_id, user_id, agent_id, worker_id,
  grantee_app_id, action, action_values, starts_at, expires_at, max_uses, reason ON grants
FOR EACH ROW EXECUTE FUNCTION hadron_grant_signing_stale();
-- #5001 (cor:acl:140:07, :09; ruling 0255 item 19): one passkey touch over a SELECTION of one App's pending grants. One source of
-- SQL (conventions:append-only-table-trigger): included by post-push.sql AFTER grant-signing-invariants.sql and appended
-- byte-identical to migration 20261125130000_grant_selection_signing (pinned by src/lib/signing/grantSelection5001.test.ts).
-- Every timestamp is the DB clock (hadron_signing_now(), prisma/signing-invariants.sql).
--
-- A selection is one row; each of its grants is an ITEM, an ordinary grant_signing_requests row with selection_id set (so the
-- per-grant stale trigger and the activation guard in grant-invariants.sql stay per grant and unchanged). A selection begins
-- open and ends exactly once. When it ends, the items still open end with it (completed: stale; the others: the selection's own
-- end). The touch record (grant_selection_signatures) is insert-only against an open, unexpired selection, by the signer's own
-- unrevoked passkey, and keeps the signed item list: every item must be one of the selection's item requests at the version and
-- terms hash that request pinned, in ascending grant id, at most the cap. Both tables are deleted only with their App.
-- TRUNCATE fires no row trigger; it is the TEST-ONLY cleanup path (src/test/helpers.ts cleanDb).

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

-- Selections: begin open, pinned fields immutable, one end, DB-clock times, deleted only with their App.
CREATE OR REPLACE FUNCTION hadron_guard_grant_signing_selection() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  platform_now timestamp(3) := hadron_signing_now();
  lifetime interval;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM apps WHERE id = OLD.app_id) THEN
      RAISE EXCEPTION 'Grant signing selections are kept for the App''s lifetime' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state IS DISTINCT FROM 'open' OR NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'A grant signing selection begins open' USING ERRCODE = '23514';
    END IF;
    -- The inserter states both times from ONE clock read; the lifetime is their difference, and the start is re-stamped here.
    lifetime := NEW.expires_at - NEW.created_at;
    NEW.created_at := platform_now;
    NEW.expires_at := platform_now + lifetime;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF ROW(NEW.id, NEW.app_id, NEW.payload_version, NEW.requester_user_id, NEW.requester_app_id, NEW.requester_worker_id,
         NEW.requester_session_id, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.app_id, OLD.payload_version, OLD.requester_user_id, OLD.requester_app_id, OLD.requester_worker_id,
         OLD.requester_session_id, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'A grant signing selection''s pinned fields are immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state <> 'open' THEN
    RAISE EXCEPTION 'A grant signing selection ends exactly once' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'open' THEN
    IF NEW.ended_at IS NOT NULL THEN
      RAISE EXCEPTION 'An open grant signing selection has no end time' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state = 'expired' THEN
    IF platform_now < OLD.expires_at THEN
      RAISE EXCEPTION 'A grant signing selection expires only once its lifetime has passed' USING ERRCODE = '23514';
    END IF;
    NEW.ended_at := OLD.expires_at;
    RETURN NEW;
  END IF;
  IF platform_now >= OLD.expires_at THEN
    RAISE EXCEPTION 'An expired grant signing selection cannot end any other way' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'completed' AND NOT EXISTS (SELECT 1 FROM grant_selection_signatures WHERE selection_id = NEW.id) THEN
    RAISE EXCEPTION 'A grant signing selection completes only with its touch record' USING ERRCODE = '23514';
  END IF;
  NEW.ended_at := platform_now;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS grant_signing_selection_guard ON grant_signing_selections;
CREATE TRIGGER grant_signing_selection_guard BEFORE INSERT OR UPDATE OR DELETE ON grant_signing_selections
FOR EACH ROW EXECUTE FUNCTION hadron_guard_grant_signing_selection();

-- When a selection ends, the items still open end with it (ruling R6: a new request is needed for what did not activate). A
-- completed selection leaves its failed items stale; the other ends carry through; an expiry ends them at the same deadline.
CREATE OR REPLACE FUNCTION hadron_end_selection_items() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.state = 'open' AND NEW.state <> 'open' THEN
    UPDATE grant_signing_requests
       SET state = CASE WHEN NEW.state = 'completed' THEN 'stale' ELSE NEW.state END
     WHERE selection_id = NEW.id AND state = 'open';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS grant_signing_selection_end_items ON grant_signing_selections;
CREATE TRIGGER grant_signing_selection_end_items AFTER UPDATE OF state ON grant_signing_selections
FOR EACH ROW EXECUTE FUNCTION hadron_end_selection_items();

-- Touch records: insert-only against an open, unexpired selection, by the signer's own unrevoked passkey, over items that are
-- exactly some of the selection's item requests at their pins, ascending by grant id; never updated; deleted only with the App.
CREATE OR REPLACE FUNCTION hadron_guard_grant_selection_signature() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  platform_now timestamp(3);
  sel grant_signing_selections%ROWTYPE;
  prev text := NULL;
  item jsonb;
  gid text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM grant_signing_selections WHERE id = OLD.selection_id) THEN
      RAISE EXCEPTION 'Grant selection signature records are never deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Grant selection signature records are append-only' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO sel FROM grant_signing_selections WHERE id = NEW.selection_id FOR UPDATE;
  platform_now := hadron_signing_now();
  IF NOT FOUND OR sel.state <> 'open' OR platform_now >= sel.expires_at THEN
    RAISE EXCEPTION 'A selection signature needs an open signing selection' USING ERRCODE = '23514';
  END IF;
  IF NEW.payload_version IS DISTINCT FROM sel.payload_version THEN
    RAISE EXCEPTION 'A selection signature must sign exactly what its selection pinned' USING ERRCODE = '23514';
  END IF;
  FOR item IN SELECT * FROM jsonb_array_elements(NEW.items) LOOP
    IF jsonb_typeof(item) <> 'object' OR (SELECT count(*) FROM jsonb_object_keys(item)) <> 3
       OR jsonb_typeof(item -> 'grantId') <> 'string' OR jsonb_typeof(item -> 'version') <> 'number'
       OR (item ->> 'version') !~ '^[0-9]{1,9}$'
       OR jsonb_typeof(item -> 'termsHash') <> 'string' THEN
      RAISE EXCEPTION 'A selection signature item is a grant id, a version and a terms hash' USING ERRCODE = '23514';
    END IF;
    gid := item ->> 'grantId';
    -- Strictly ascending by byte order of the id (the order the payload is built in): no duplicate, no reordering.
    IF prev IS NOT NULL AND convert_to(gid, 'UTF8') <= convert_to(prev, 'UTF8') THEN
      RAISE EXCEPTION 'A selection signature lists its items in ascending grant id, once each' USING ERRCODE = '23514';
    END IF;
    prev := gid;
    IF NOT EXISTS (SELECT 1 FROM grant_signing_requests r
                    WHERE r.selection_id = NEW.selection_id AND r.grant_id = gid
                      AND r.version = (item ->> 'version')::int AND r.terms_hash = item ->> 'termsHash'
                      AND r.payload_version = sel.payload_version) THEN
      RAISE EXCEPTION 'A selection signature item must be an item of its selection at its pinned terms' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM passkey_credentials
                  WHERE id = NEW.passkey_credential_id AND owner_id = NEW.signer_id AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'A selection signature needs the signer''s own unrevoked passkey' USING ERRCODE = '23514';
  END IF;
  NEW.verified_at := platform_now;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS grant_selection_signature_guard ON grant_selection_signatures;
CREATE TRIGGER grant_selection_signature_guard BEFORE INSERT OR UPDATE OR DELETE ON grant_selection_signatures
FOR EACH ROW EXECUTE FUNCTION hadron_guard_grant_selection_signature();

-- #5001: the selection's FK-free requester worker and session ids join the closed #1162 fence inventory (this file's own entry in
-- src/lib/workerReferenceFence1162.test.ts laterFences).
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "grant_signing_selections";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "grant_signing_selections"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.requester_worker_id', 's:$.requester_session_id');
