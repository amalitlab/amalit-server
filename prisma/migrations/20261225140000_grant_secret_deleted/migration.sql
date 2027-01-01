-- #8528 (hrn:node:hadronmemory.com:specs:cor:acl:140:03, Vera V2(c); QACO = A, Holger, 2026-12-25): deleting an App secret ends every
-- grant that names it, pending or active, `secret.reveal` and `secret.use`, in the delete's own transaction. A new derived grant state,
-- SECRET_DELETED, read from one new nullable FACT, `grants.secret_deleted_at` (a stamp like `holder_departed_at`).
-- expand-safe: the previous image runs against this schema. The column is nullable with no default and nothing the previous image
-- writes or reads names it. MIXED-IMAGE CAVEAT: the previous image's revoke, withdraw and departure doors (endHeldGrants,
-- endAgentGrantsAtApps, the user-erasure UPDATE, endGrant) do not filter on the new column. The guard therefore SKIPS (RETURN NULL) a
-- revoke or departure stamp aimed at a row already stamped SECRET_DELETED, so such a statement finishes and leaves that row as it is
-- (the first end stands); it would otherwise abort the whole set-based statement. That skip is rollout-only: drop it (a later
-- migration re-creating hadron_guard_grant without the marked block) once no old image serves. An old-image USE of a stamped
-- grant still raises 23514 on that row only (the old image reads the grant as live). The previous image never writes the stamp.
-- The backfill of grants that already name a
-- deleted secret (the contract step) and its read-only production preflight are amalit-server#8536, not here.
-- The two canonical invariants files follow verbatim, grant-signing-invariants.sql first and grant-invariants.sql last (the order
-- post-push.sql applies them): the grant guard (insert leaves the column NULL; one stamp, only once the secret is gone; a stamped row
-- takes no revoke or departure), the six enders, and the signing path (the request insert guard, the signature guard and the stale trigger,
-- which now also fires on the new column). This is now the newest carrier of both, pinned by
-- src/modules/platform/lib/grants/grantRow3668.test.ts and src/modules/platform/test/integration/grantSigning3649.test.ts. It refuses on
-- no data (the new clauses are true for every existing row: the column is NULL everywhere), so it needs no HDPRF preflight. It re-creates
-- every function of both files, which resets each one's own search_path setting, so 20261225140100_guard_function_search_path_repin follows.
ALTER TABLE grants ADD COLUMN IF NOT EXISTS secret_deleted_at timestamp(3);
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
        AND g.activated_at IS NULL AND g.revoked_at IS NULL AND g.holder_departed_at IS NULL AND g.secret_deleted_at IS NULL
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
     OR g.activated_at IS NOT NULL OR g.revoked_at IS NOT NULL OR g.holder_departed_at IS NOT NULL OR g.secret_deleted_at IS NOT NULL THEN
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
  IF ROW(NEW.version, NEW.revoked_at, NEW.holder_departed_at, NEW.secret_deleted_at, NEW.activated_at, NEW.app_id, NEW.user_id, NEW.agent_id, NEW.worker_id,
         NEW.grantee_app_id, NEW.action, NEW.action_values, NEW.starts_at, NEW.expires_at, NEW.max_uses, NEW.reason)
     IS DISTINCT FROM
     ROW(OLD.version, OLD.revoked_at, OLD.holder_departed_at, OLD.secret_deleted_at, OLD.activated_at, OLD.app_id, OLD.user_id, OLD.agent_id, OLD.worker_id,
         OLD.grantee_app_id, OLD.action, OLD.action_values, OLD.starts_at, OLD.expires_at, OLD.max_uses, OLD.reason) THEN
    PERFORM hadron_end_open_grant_signing_requests(NEW.id);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS grant_signing_stale ON grants;
CREATE TRIGGER grant_signing_stale AFTER UPDATE OF version, revoked_at, holder_departed_at, secret_deleted_at, activated_at, app_id, user_id, agent_id, worker_id,
  grantee_app_id, action, action_values, starts_at, expires_at, max_uses, reason ON grants
FOR EACH ROW EXECUTE FUNCTION hadron_grant_signing_stale();
-- #3668 (S1a): the database half of the grant row, its events and the actions table. One source; the newest migration to
-- carry it (today 20261225140000_grant_secret_deleted) ends with it verbatim (pinned by src/lib/grants/grantRow3668.test.ts), and
-- post-push.sql applies it.
--
-- GRANTS. Exactly one holder (a user, an agent, a worker or an App); the CHECK cannot pass on NULL, because
-- num_nonnulls() is never NULL. The holder ids are SEALED (no foreign key, #3690 S2a-h): a holder that goes ENDS its grant and
-- the record stays (cor:acl:140:03, ruling 0255 item 3), so the id must outlive the row, and SET NULL would break the CHECK.
-- The kind of holder is the column that is set; `holder_departed_at` is the end. An INSERT must name a holder that exists and
-- has not gone (a FOR SHARE read, the lock a foreign key took), so a new row cannot race a holder's departure. A row ARRIVES PENDING: no activation, verification, signature, revocation or use, so no
-- path can mint a live row (ruling 0099, the database half). After that a row is never edited. The only moves are:
--   * it ACTIVATES once (#3649 slice C, cor:acl:140:07, :04): activated_at goes from NULL to the database clock, together with
--     verification_kind 'passkey', verified_by (the signer) and signature_id, which must name a signature record of THIS
--     grant at its current version, by that signer, whose signing request has completed. The signer becomes the issuer
--     (issuer_user_id := verified_by). Only a grant not revoked, not left by its holder and not past its expiry activates, and
--     nothing else moves in the same update. After that the three activation columns never move again;
--   * it is USED (#3483, cor:acl:140:03 single-use and repeating grants): use_count goes up by exactly one, and only while the
--     row is live on the database clock (activated, not revoked, holder not gone, App not deleted, started, not expired, below
--     its max_uses), with nothing else moving but updated_at. The caller holds the row FOR UPDATE and writes the USE event;
--   * it ends ONCE, by revoked_at stamped together with revoked_by, or by its HOLDER going: holder_departed_at is stamped
--     (NULL to a time, never back) by the AFTER DELETE triggers below on every hard delete of a holder row, and by the
--     deleting code on the soft deletes (an erased person, a retired worker, a deleted agent or App). #4767 (Grants R6):
--     an agent's own withdrawal through a run names no person, so withdrawn_at (the same instant, on a row never
--     activated) pairs with revoked_at instead. The first end stands:
--     a row already revoked, departed, expired or spent (an ACTIVATED row past its expiry or at its count) is not stamped (ruling 0259).
--     A departure records its CAUSE (holder_departure_reason, #4180) in the same statement, never afterwards; the cause must
--     fit the holder's kind and what happened to the holder. A stamp with no cause is admitted (the previous image's) and stays so;
--   * it ends ONCE more, when the App secret it names is DELETED (#8528, cor:acl:140:03, Vera V2(c); QACO = A): secret_deleted_at is
--     stamped (NULL to a time, never back) by deleteLockedAppSecret in the deleting transaction, AFTER the secret row is gone, and only on a
--     secret.reveal or secret.use grant whose secret row no longer exists; a row already revoked, departed, expired or spent is not
--     stamped, and a stamped row takes no revoke or departure stamp afterwards (the first end stands, ruling 0259);
--     ROLLOUT ONLY: an old-image revoke or departure UPDATE that reaches a row already stamped SECRET_DELETED is skipped (the row is left
--     as it is, the rest of the statement completes), as the current image's own `secret_deleted_at IS NULL` filter does. Drop the skip
--     once no old image serves (#8528).
--   * an erased issuer's or requester's link goes: issuer_user_id or requested_by_user_id becomes NULL and the reason stays (cor:acl:140:08), and only when that
--     person is ERASED (the users row is soft-deleted, or gone), never for a live person;
--   * along a user merge ALREADY recorded in user_merges (mergeUsers writes that row before it rewrites links; the
--     #1332 report trigger uses the same proof), a person link moves from the merged-away user to the survivor, and only
--     to that survivor: holder, issuer, requester, revoker, verifier. Never to NULL, never to another kind of holder,
--     never to another App; every other column stays.
-- A DELETE is refused unless the App is already gone (the ON DELETE CASCADE of a hard delete). TRUNCATE fires no row
-- trigger; it is the TEST-ONLY cleanup path (src/test/helpers.ts cleanDb).
ALTER TABLE grants DROP CONSTRAINT IF EXISTS chk_grants_exactly_one_holder;
ALTER TABLE grants ADD CONSTRAINT chk_grants_exactly_one_holder CHECK (
  num_nonnulls(user_id, agent_id, worker_id, grantee_app_id) = 1
);
ALTER TABLE grants DROP CONSTRAINT IF EXISTS chk_grants_shape;
ALTER TABLE grants ADD CONSTRAINT chk_grants_shape CHECK (
  btrim(reason) <> '' AND
  (max_uses IS NULL OR max_uses > 0) AND
  use_count >= 0 AND
  (max_uses IS NULL OR use_count <= max_uses) AND
  version >= 1 AND
  (starts_at IS NULL OR expires_at IS NULL OR starts_at < expires_at) AND
  -- #4767 (Grants R6): an end names a person, or carries the withdrawal marker, or both (a person's withdrawal) — never
  -- neither. An agent's withdrawal through a run records no person: withdrawn_at pairs with revoked_at instead; a REVOKE
  -- still names a person (an end with neither a revoker nor the marker is refused), and a revoker only ever lands on an
  -- ended row. The marker admits a personless end only on a RUN-MADE row (Rook SEC10 on #4803, defense in depth: the code
  -- already restricts personless ends to the run door, and the database refuses one on a person's or a worker's request —
  -- every pre-#4767 withdrawn row has its revoker, so none is refused by this). A marker with no end (withdrawn_at set,
  -- revoked_at NULL) stays admitted exactly as before #4767: the equal-timestamp line below reads such a row as NULL, a
  -- CHECK passes on NULL, and the #4001 lifecycle negative control rides that tolerance.
  (revoked_by IS NULL OR revoked_at IS NOT NULL) AND
  -- #4175: an install-written row (requested_by_agent_id) is an agent's own request too, so its withdrawal through a run is personless.
  (revoked_at IS NULL OR revoked_by IS NOT NULL OR (withdrawn_at IS NOT NULL AND (requested_by_run_id IS NOT NULL OR requested_by_agent_id IS NOT NULL))) AND
  (revoked_by IS NULL OR revoked_by <> '') AND
  (withdrawn_at IS NULL OR (withdrawn_at = revoked_at AND activated_at IS NULL)) AND
  -- #4180: a departure cause only on a departed row, and only a cause of the holder's own kind (codes carry no wording, R5).
  -- (No CASE here: a top-level END reads as a transaction end to scripts/db/migrationTransaction.ts; with exactly one holder,
  -- chk_grants_exactly_one_holder, the OR of the four arms is the same rule.)
  (holder_departure_reason IS NULL OR (holder_departed_at IS NOT NULL AND (
     (user_id IS NOT NULL AND holder_departure_reason IN ('USER_ERASED', 'ORG_LEFT', 'ORG_REMOVED'))
     OR (worker_id IS NOT NULL AND holder_departure_reason IN ('WORKER_RETIRED', 'WORKER_DELETED'))
     OR (agent_id IS NOT NULL AND holder_departure_reason IN ('AGENT_DELETED', 'AGENT_UNINSTALLED', 'AGENT_IMPORTER_UNINSTALLED',
                                                              'AGENT_IMPORTER_DELETED', 'AGENT_IMPORT_REMOVED', 'AGENT_LICENSE_REVOKED',
                                                              'AGENT_LICENSE_EXPIRED', 'ORG_DELETED'))
     OR (grantee_app_id IS NOT NULL AND holder_departure_reason = 'APP_DELETED'))))
);
-- #4175 (cor:acl:140:01, Holger 2026-11-22 item 3): a grant an install copied from an agent's grant-request node names THAT AGENT (the
-- installed agent, or a base agent whose request passed down) as its requester, and is held by an agent (the installed one). No person,
-- worker, session or run is its requester as well; the installing person is the actor of its CREATE event, never the requester.
ALTER TABLE grants DROP CONSTRAINT IF EXISTS chk_grants_agent_requester;
ALTER TABLE grants ADD CONSTRAINT chk_grants_agent_requester CHECK (
  requested_by_agent_id IS NULL OR (requested_by_agent_id <> '' AND agent_id IS NOT NULL AND requested_by_user_id IS NULL AND requested_by_worker_id IS NULL
                                    AND requested_by_session_id IS NULL AND requested_by_run_id IS NULL)
);
-- True when `old_id` was merged into `new_id` (a recorded merge), the only proof a person link may move on.
CREATE OR REPLACE FUNCTION hadron_grant_link_merged(old_id text, new_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT old_id IS NOT NULL AND new_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.user_merges m WHERE m.source_user_id = old_id AND m.target_user_id = new_id)
$$;
-- #4172: the SQL twin of resolveAppInstallation (src/lib/appInstallations.ts) as the grant guard needs it: does this agent still have an
-- EFFECTIVE installation in this App? TRUE when EITHER a physical app_agents row exists and the agent is live, OR the agent is
-- installed by DERIVATION (#2168): the App belongs to a live organization and is itself live and not uninstalled, a LIVE parent
-- agent is installed in it by row, an agent_imports edge parent -> agent exists, the imported agent is live, the agent's own
-- organization (if any) is live, and the organization's licence to the agent is usable (an activated, unrevoked, unexpired
-- agent_org_grants row, or with no row at all, the agent's own organization is the App's: orgAgentLicenseUsable). It reads the
-- database clock for the licence expiry. Drift from the code is pinned by a differential test (resolveAppInstallation vs this).
CREATE OR REPLACE FUNCTION hadron_agent_installed_in_app(p_app_id text, p_agent_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM app_agents aa JOIN agents g ON g.id = aa.agent_id
                  WHERE aa.app_id = p_app_id AND aa.agent_id = p_agent_id AND g.deleted_at IS NULL)
      OR EXISTS (
        SELECT 1
          FROM apps ap
          JOIN organizations o ON o.id = ap.organization_id AND o.deleted_at IS NULL
          JOIN agents ia ON ia.id = p_agent_id AND ia.deleted_at IS NULL
          JOIN agent_imports ai ON ai.imported_agent_id = ia.id
          JOIN app_agents pa ON pa.app_id = ap.id AND pa.agent_id = ai.parent_agent_id
          JOIN agents pg ON pg.id = pa.agent_id AND pg.deleted_at IS NULL
         WHERE ap.id = p_app_id AND ap.deleted_at IS NULL AND ap.uninstalled_at IS NULL
           AND (ia.organization_id IS NULL OR EXISTS (SELECT 1 FROM organizations ao WHERE ao.id = ia.organization_id AND ao.deleted_at IS NULL))
           AND CASE WHEN EXISTS (SELECT 1 FROM agent_org_grants l WHERE l.org_id = ap.organization_id AND l.agent_id = ia.id)
                    THEN EXISTS (SELECT 1 FROM agent_org_grants l WHERE l.org_id = ap.organization_id AND l.agent_id = ia.id
                                  AND l.activated_at IS NOT NULL AND l.revoked_at IS NULL
                                  AND (l.expires_at IS NULL OR l.expires_at > (clock_timestamp() AT TIME ZONE 'UTC')))
                    ELSE ia.organization_id = ap.organization_id END)
$$;

-- #4180 (Antonio N1): ONE statement of whether a departure cause agrees with what happened to the holder. The guard refuses a
-- cause that does not fit; every stamping door and trigger records through hadron_fit_departure_cause, which uses this same
-- function, so the two can never drift. A person who LEFT or was REMOVED is still a live account, an ERASED one is not; a retired
-- worker's row is still there, a DELETED one's is gone; a DELETED agent is gone or soft-deleted, one that lost its installation is
-- not. (The kind is chk_grants_shape's; a grantee App's only cause is APP_DELETED.)
CREATE OR REPLACE FUNCTION hadron_departure_cause_fits(p_reason text, p_user_id text, p_worker_id text, p_agent_id text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_reason IN ('ORG_LEFT', 'ORG_REMOVED')
      THEN EXISTS (SELECT 1 FROM users u WHERE u.id = p_user_id AND u.deleted_at IS NULL)
    WHEN p_reason = 'USER_ERASED'
      THEN NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p_user_id AND u.deleted_at IS NULL)
    WHEN p_reason = 'WORKER_RETIRED' THEN EXISTS (SELECT 1 FROM workers k WHERE k.id = p_worker_id)
    WHEN p_reason = 'WORKER_DELETED' THEN NOT EXISTS (SELECT 1 FROM workers k WHERE k.id = p_worker_id)
    WHEN p_reason = 'AGENT_DELETED'
      THEN NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = p_agent_id AND a.deleted_at IS NULL)
    WHEN p_reason IN ('AGENT_UNINSTALLED', 'AGENT_IMPORTER_UNINSTALLED', 'AGENT_IMPORTER_DELETED', 'AGENT_IMPORT_REMOVED', 'AGENT_LICENSE_REVOKED',
                      'AGENT_LICENSE_EXPIRED', 'ORG_DELETED')
      THEN EXISTS (SELECT 1 FROM agents a WHERE a.id = p_agent_id AND a.deleted_at IS NULL)
    ELSE TRUE END
$$;
-- #4180 (Antonio BLIND P2): the cause a door records yields to what already happened to the holder. A door ending the grants of an
-- agent that is already deleted (unstamped rows) records AGENT_DELETED, not the install loss it judged; a person already erased
-- records USER_ERASED; a retired worker whose row is gone records WORKER_DELETED. Without the yield the guard would refuse the
-- stamp and roll the whole door back.
CREATE OR REPLACE FUNCTION hadron_fit_departure_cause(p_reason text, p_user_id text, p_worker_id text, p_agent_id text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_reason IS NULL OR hadron_departure_cause_fits(p_reason, p_user_id, p_worker_id, p_agent_id) THEN p_reason
    WHEN p_user_id IS NOT NULL THEN 'USER_ERASED'
    WHEN p_worker_id IS NOT NULL THEN 'WORKER_DELETED'
    WHEN p_agent_id IS NOT NULL THEN 'AGENT_DELETED'
    ELSE p_reason END
$$;
CREATE OR REPLACE FUNCTION hadron_guard_grant() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  -- Columns that may differ between OLD and NEW; each is judged by its own rule below.
  movable text[] := ARRAY['updated_at', 'use_count', 'user_id', 'issuer_user_id', 'requested_by_user_id', 'verified_by', 'revoked_at', 'revoked_by',
                          'holder_departed_at', 'holder_departure_reason', 'activated_at', 'verification_kind', 'signature_id', 'withdrawn_at',
                          'secret_deleted_at'];
  db_now timestamp(3) := (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM apps WHERE id = OLD.app_id) THEN
      RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.activated_at IS NOT NULL OR NEW.verification_kind IS NOT NULL OR NEW.verified_by IS NOT NULL
       OR NEW.signature_id IS NOT NULL OR NEW.revoked_by IS NOT NULL
       -- (a personless revoked_at is refused by chk_grants_shape's end pairing)
       OR NEW.use_count <> 0 OR NEW.version <> 1 OR NEW.holder_departed_at IS NOT NULL OR NEW.withdrawn_at IS NOT NULL
       OR NEW.secret_deleted_at IS NOT NULL THEN
      -- (#4180: a departure cause cannot arrive either: chk_grants_shape admits one only beside the departure stamp refused here)
      RAISE EXCEPTION 'grants must arrive pending' USING ERRCODE = '23514';
    END IF;
    -- The holder must exist and not have gone. FOR SHARE: a departure that updates the holder row waits for this row (and a
    -- departure that committed first is seen), the protection a foreign key gave. A holder id with no row is never a grant.
    -- (Judged only for exactly one holder: zero or several is chk_grants_exactly_one_holder's refusal, which runs next.)
    IF num_nonnulls(NEW.user_id, NEW.agent_id, NEW.worker_id, NEW.grantee_app_id) = 1 THEN
      IF NEW.user_id IS NOT NULL THEN
        PERFORM 1 FROM users WHERE id = NEW.user_id AND deleted_at IS NULL FOR SHARE;
      ELSIF NEW.agent_id IS NOT NULL THEN
        PERFORM 1 FROM agents WHERE id = NEW.agent_id AND deleted_at IS NULL FOR SHARE;
      ELSIF NEW.worker_id IS NOT NULL THEN
        PERFORM 1 FROM workers WHERE id = NEW.worker_id AND retired_at IS NULL FOR SHARE;
      ELSE
        PERFORM 1 FROM apps WHERE id = NEW.grantee_app_id AND deleted_at IS NULL FOR SHARE;
      END IF;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'a grant needs a holder that exists and has not gone' USING ERRCODE = '23503';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: nothing but the movable columns may differ.
  IF (to_jsonb(NEW) - movable) <> (to_jsonb(OLD) - movable) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- A use (#3483): +1 on a row live at this instant, and nothing else in the same update. The caller holds the row FOR UPDATE,
  -- so the revocation, departure, expiry and count read here are the row's newest.
  IF NEW.use_count IS DISTINCT FROM OLD.use_count THEN
    IF NEW.use_count IS DISTINCT FROM OLD.use_count + 1
       OR OLD.activated_at IS NULL OR OLD.revoked_at IS NOT NULL OR OLD.holder_departed_at IS NOT NULL OR OLD.secret_deleted_at IS NOT NULL
       OR (OLD.starts_at IS NOT NULL AND OLD.starts_at > db_now)
       OR (OLD.expires_at IS NOT NULL AND OLD.expires_at <= db_now)
       OR (OLD.max_uses IS NOT NULL AND OLD.use_count >= OLD.max_uses)
       -- #4163: the action's own limits (cor:acl:140:02, ruling of 2026-11-14): its count of uses and its lifetime from activation.
       OR EXISTS (SELECT 1 FROM actions x WHERE x.name = OLD.action
                   AND ((x.max_uses IS NOT NULL AND OLD.use_count >= x.max_uses)
                     OR (x.lifetime_seconds IS NOT NULL AND OLD.activated_at + make_interval(secs => x.lifetime_seconds) <= db_now)))
       OR EXISTS (SELECT 1 FROM apps p WHERE p.id = OLD.app_id AND p.deleted_at IS NOT NULL)
       OR (to_jsonb(NEW) - ARRAY['updated_at', 'use_count']) <> (to_jsonb(OLD) - ARRAY['updated_at', 'use_count']) THEN
      RAISE EXCEPTION 'grants are append-only: a use adds one to a live grant and moves nothing else' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- The one activation (#3649 slice C): a pending grant, by its own completed signature, and nothing else in the same update.
  -- The signer becomes the issuer; the time is the database's. The caller holds the grant row (FOR UPDATE) when it writes this,
  -- so the revocation, departure and expiry read here are the row's newest.
  IF OLD.activated_at IS NULL AND NEW.activated_at IS NOT NULL THEN
    IF OLD.revoked_at IS NOT NULL OR OLD.holder_departed_at IS NOT NULL OR OLD.secret_deleted_at IS NOT NULL
       OR (OLD.expires_at IS NOT NULL AND OLD.expires_at <= db_now)
       OR OLD.verification_kind IS NOT NULL OR OLD.signature_id IS NOT NULL OR OLD.verified_by IS NOT NULL
       OR NEW.verification_kind IS DISTINCT FROM 'passkey' OR NEW.verified_by IS NULL OR NEW.signature_id IS NULL
       OR ROW(NEW.user_id, NEW.requested_by_user_id, NEW.revoked_at, NEW.revoked_by, NEW.holder_departed_at, NEW.secret_deleted_at)
          IS DISTINCT FROM ROW(OLD.user_id, OLD.requested_by_user_id, OLD.revoked_at, OLD.revoked_by, OLD.holder_departed_at, OLD.secret_deleted_at)
       OR NOT EXISTS (SELECT 1 FROM grant_signatures s JOIN grant_signing_requests r ON r.id = s.signing_request_id
                       WHERE s.id = NEW.signature_id AND s.grant_id = OLD.id AND r.grant_id = OLD.id
                         AND s.version = OLD.version AND r.version = OLD.version
                         AND s.signer_id = NEW.verified_by AND r.state = 'completed') THEN
      RAISE EXCEPTION 'grants are append-only: a grant activates once, by its own completed signature' USING ERRCODE = '23514';
    END IF;
    NEW.issuer_user_id := NEW.verified_by;
    NEW.activated_at := db_now;
    RETURN NEW;
  END IF;
  IF ROW(NEW.activated_at, NEW.verification_kind, NEW.signature_id) IS DISTINCT FROM ROW(OLD.activated_at, OLD.verification_kind, OLD.signature_id) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- #8528, ROLLOUT ONLY: a revoke or a departure stamp aimed at a row its secret's deletion already ended is SKIPPED, not refused. The
  -- current image never aims one (its enders filter on secret_deleted_at); the PREVIOUS image's set-based enders do not know the column,
  -- and one stamped row in their statement would otherwise abort the whole statement (account erasure, worker retire, App delete) until
  -- that image drains. The first end stands (ruling 0259), so skipping is what a filter would have done. Narrow on purpose: only a
  -- NULL-to-time revoke or departure, moving nothing else, on a row whose stamp stays as it is. Any other change to a stamped row, and
  -- every direct stamp, clear or move of the stamp, still reaches the refusals below. Drop this block once no old image serves.
  IF OLD.secret_deleted_at IS NOT NULL AND NEW.secret_deleted_at IS NOT DISTINCT FROM OLD.secret_deleted_at AND (
       (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.holder_departed_at IS NOT DISTINCT FROM OLD.holder_departed_at)
    OR (OLD.holder_departed_at IS NULL AND NEW.holder_departed_at IS NOT NULL AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at)) THEN
    RETURN NULL;
  END IF;
  -- The one revoke: stamped once, together with its revoker (the shape CHECK pairs the two). #4767: a run-withdrawn row has
  -- revoked_by NULL, so the already-ended test is on revoked_at itself, not on the revoker the row may not carry.
  IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    -- #8528: a grant its secret's deletion ended keeps that first end: no revoke is stamped on it.
    IF NEW.revoked_at IS NULL OR OLD.revoked_at IS NOT NULL OR OLD.secret_deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.revoked_by IS DISTINCT FROM OLD.revoked_by THEN
    IF NOT hadron_grant_link_merged(OLD.revoked_by, NEW.revoked_by) THEN
      RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
    END IF;
  END IF;
  -- #4173: the withdrawal marker is set once, in the very statement that stamps the revoke (equal to it), on a row never activated.
  -- Never cleared, moved, or added to a row already revoked.
  IF NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at
     AND (OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR OLD.revoked_at IS NOT NULL OR OLD.activated_at IS NOT NULL
          OR NEW.revoked_at IS NULL OR NEW.withdrawn_at <> NEW.revoked_at) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- The departure of the holder: stamped once (NULL to a time), only on a grant not already ended, never cleared or moved.
  -- A row the holder left cannot be re-pointed (the person link below also refuses it).
  IF NEW.holder_departed_at IS DISTINCT FROM OLD.holder_departed_at
     AND (OLD.holder_departed_at IS NOT NULL OR NEW.holder_departed_at IS NULL OR OLD.revoked_at IS NOT NULL OR OLD.secret_deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- #8528: the secret's deletion ends a grant ONCE: stamped (NULL to a time, never moved or cleared) only on a secret.reveal or
  -- secret.use grant not already ended, in a statement that moves no other end stamp, and only once the secret it names is GONE (the
  -- deleting door stamps after its DELETE, in the same transaction), so a stamp by hand on a live secret is refused. The time may be
  -- PAST (the backfill #8536 stamps at the deletion's own time, even on a row whose expiry has since passed) and never in the future.
  IF NEW.secret_deleted_at IS DISTINCT FROM OLD.secret_deleted_at AND (
       OLD.secret_deleted_at IS NOT NULL OR NEW.secret_deleted_at IS NULL
    OR OLD.revoked_at IS NOT NULL OR OLD.holder_departed_at IS NOT NULL
    OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.holder_departed_at IS DISTINCT FROM OLD.holder_departed_at
    OR OLD.action NOT IN ('secret.reveal', 'secret.use')
    OR NEW.secret_deleted_at > db_now
    OR OLD.action_values->>'secret' IS NULL
    OR EXISTS (SELECT 1 FROM secrets sd WHERE sd.id = OLD.action_values->>'secret')) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- The stamp is a FACT, so it needs its cause: the sealed holder has actually gone (the row is gone, soft-deleted, or the worker
  -- retired). A bare stamp on a live holder would end a grant by hand; the issuer link below has the same proof. (A hard delete
  -- stamps from the AFTER DELETE trigger, when the row is already gone.)
  IF NEW.holder_departed_at IS DISTINCT FROM OLD.holder_departed_at AND (
       -- #4171: a live person's grant may be stamped only on proof the person left the organization that owns the grant's App: the App
       -- belongs to an organization and the person has no live membership there (a membership live only in ANOTHER organization does
       -- not block; a user-owned App has no org leave, so a live person's stamp there stays refused).
       EXISTS (SELECT 1 FROM users u WHERE u.id = OLD.user_id AND u.deleted_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM apps ga WHERE ga.id = OLD.app_id AND ga.organization_id IS NOT NULL
                               AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = OLD.user_id
                                               AND m.organization_id = ga.organization_id AND m.deleted_at IS NULL)))
       -- #4172: a live agent's grant may be stamped only once the agent has no effective installation in the grant's App.
    OR EXISTS (SELECT 1 FROM agents a WHERE a.id = OLD.agent_id AND a.deleted_at IS NULL
               AND hadron_agent_installed_in_app(OLD.app_id, OLD.agent_id))
    OR EXISTS (SELECT 1 FROM workers k WHERE k.id = OLD.worker_id AND k.retired_at IS NULL)
    OR EXISTS (SELECT 1 FROM apps p WHERE p.id = OLD.grantee_app_id AND p.deleted_at IS NULL)) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- #4180: the cause is written only in the statement that stamps the departure (the first end's cause stands: never changed, cleared
  -- or added later), and it must agree with what happened to the holder (hadron_departure_cause_fits, the one statement of it).
  IF NEW.holder_departure_reason IS DISTINCT FROM OLD.holder_departure_reason AND (
       OLD.holder_departure_reason IS NOT NULL OR OLD.holder_departed_at IS NOT NULL OR NEW.holder_departed_at IS NULL
    OR NOT hadron_departure_cause_fits(NEW.holder_departure_reason, OLD.user_id, OLD.worker_id, OLD.agent_id)) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  IF OLD.holder_departed_at IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- An erased issuer's link goes (cor:acl:140:08), and ONLY for an erased person: the users row is soft-deleted, or gone (the
  -- foreign key's SET NULL on a hard delete runs after the row is deleted). Any other move of a person link must follow a recorded merge.
  IF NEW.issuer_user_id IS DISTINCT FROM OLD.issuer_user_id
     AND NOT (NEW.issuer_user_id IS NULL AND OLD.issuer_user_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = OLD.issuer_user_id AND u.deleted_at IS NULL))
     AND NOT hadron_grant_link_merged(OLD.issuer_user_id, NEW.issuer_user_id) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  -- #3813 / cor:acl:140:08, ruling 0265: only the erased requester's link may be cleared; no live-person
  -- clear or arbitrary reassignment. As for issuer erasure, all other append-only checks still apply.
  IF (NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
      AND NOT (NEW.requested_by_user_id IS NULL AND OLD.requested_by_user_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = OLD.requested_by_user_id AND u.deleted_at IS NULL))
      AND NOT hadron_grant_link_merged(OLD.requested_by_user_id, NEW.requested_by_user_id))
     OR (NEW.verified_by IS DISTINCT FROM OLD.verified_by
      AND NOT hadron_grant_link_merged(OLD.verified_by, NEW.verified_by))
     OR (NEW.user_id IS DISTINCT FROM OLD.user_id
      AND NOT hadron_grant_link_merged(OLD.user_id, NEW.user_id)) THEN
    RAISE EXCEPTION 'grants are append-only' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS grants_guard ON grants;
CREATE TRIGGER grants_guard BEFORE INSERT OR UPDATE OR DELETE ON grants
FOR EACH ROW EXECUTE FUNCTION hadron_guard_grant();

-- HOLDER DEPARTURE on a HARD delete of a holder row, whichever path deletes it (an erasure's cascade, deleteWorker, a tombstone
-- reclaim, the owner rename's raw SQL): the grants it held end, in the deleting transaction. The soft deletes (an erased
-- person, a retired worker, a deleted agent, a deleted App) fire no delete, so those doors stamp the departure in code
-- (src/lib/grants/departure.ts). Only a grant not already ended (revoked, departed, expired or spent: the first end stands), and only one whose own App still
-- exists (a scope App's hard delete takes its grants with it, so there is nothing to stamp). #4180: the second argument is the cause the
-- departure records (a hard-deleted person was erased; a hard-deleted worker, agent or App was deleted). Where a soft-deleting door
-- ran first, its own stamp and cause stand: this trigger stamps only rows not already ended.
CREATE OR REPLACE FUNCTION hadron_grant_holder_gone() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Lock first, judge second (two statements, as endHeldGrants): a grant that expired while this delete waited for the row lock
  -- must be judged on the clock AFTER the lock, so it keeps its first end instead of being stamped.
  EXECUTE format(
    'SELECT 1 FROM grants WHERE %I = $1 AND holder_departed_at IS NULL AND revoked_at IS NULL AND secret_deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM apps a WHERE a.id = grants.app_id) ORDER BY id FOR UPDATE', TG_ARGV[0]) USING OLD.id;
  EXECUTE format(
    'UPDATE grants SET holder_departed_at = (clock_timestamp() AT TIME ZONE ''UTC''), updated_at = (clock_timestamp() AT TIME ZONE ''UTC''),
        holder_departure_reason = hadron_fit_departure_cause($2, grants.user_id, grants.worker_id, grants.agent_id)
      WHERE %I = $1 AND holder_departed_at IS NULL AND revoked_at IS NULL AND secret_deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM apps a WHERE a.id = grants.app_id)
        AND NOT (activated_at IS NOT NULL AND ((expires_at IS NOT NULL AND expires_at <= (clock_timestamp() AT TIME ZONE ''UTC''))
          OR (max_uses IS NOT NULL AND use_count >= max_uses)
          OR EXISTS (SELECT 1 FROM actions x WHERE x.name = grants.action
               AND ((x.max_uses IS NOT NULL AND grants.use_count >= x.max_uses)
                 OR (x.lifetime_seconds IS NOT NULL
                     AND grants.activated_at + make_interval(secs => x.lifetime_seconds) <= (clock_timestamp() AT TIME ZONE ''UTC''))))))', TG_ARGV[0])
    USING OLD.id, TG_ARGV[1];
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS users_grant_holder_gone ON users;
CREATE TRIGGER users_grant_holder_gone AFTER DELETE ON users
FOR EACH ROW EXECUTE FUNCTION hadron_grant_holder_gone('user_id', 'USER_ERASED');
DROP TRIGGER IF EXISTS agents_grant_holder_gone ON agents;
CREATE TRIGGER agents_grant_holder_gone AFTER DELETE ON agents
FOR EACH ROW EXECUTE FUNCTION hadron_grant_holder_gone('agent_id', 'AGENT_DELETED');
DROP TRIGGER IF EXISTS workers_grant_holder_gone ON workers;
CREATE TRIGGER workers_grant_holder_gone AFTER DELETE ON workers
FOR EACH ROW EXECUTE FUNCTION hadron_grant_holder_gone('worker_id', 'WORKER_DELETED');
DROP TRIGGER IF EXISTS apps_grant_holder_gone ON apps;
CREATE TRIGGER apps_grant_holder_gone AFTER DELETE ON apps
FOR EACH ROW EXECUTE FUNCTION hadron_grant_holder_gone('grantee_app_id', 'APP_DELETED');

-- #4179 (cor:acl:140:03, Holger R2): a HARD delete of an IMPORTING PARENT agent cascades its agent_imports edges away
-- (parent_agent_id is ON DELETE CASCADE), and an imported agent left with no effective installation in an App has gone for its
-- grants there. Stamped here, in the deleting transaction, because it is a write door: the soft deletes and the code doors
-- stamp through src/lib/grants/agentInstallDeparture.ts, a hard delete fires only this trigger.
--   * Only when the PARENT row is gone. An ordinary edge removal (removeAgentImport, the parent still exists) is judged by its
--     own door under the installation locks (#4172 D2); a raw edge delete with a live parent ends nothing.
--   * hadron_agent_installed_in_app is #4172's effective-installation check: ANY route left (the child's own row, another
--     importing parent under a usable licence) keeps the grant. Only AGENT-held rows, only ones not already ended (revoked,
--     departed, expired, spent or past the action's limits: the first end stands), only ones whose own App still exists.
--   * Lock first, judge second (two statements, as hadron_grant_holder_gone): a grant that expired, or an install that
--     committed, while this delete waited for the row lock is judged on the state AFTER the lock. The grant row lock is the LAST
--     lock THIS TRIGGER takes (src/lib/grants/departure.ts, LOCK ORDER). Inside a multi-table cascade, later cascades of the same
--     delete can still lock other rows after it, so a code door that holds an installation lock and then wants a grant row can
--     deadlock with this delete. Postgres detects that and aborts one transaction whole (no partial stamp, no wrong data): the
--     delete or the door retries. No installation lock is taken here: a concurrent reinstall linearizes after the departure, and
--     a reinstall revives nothing (the stamp never clears), as for every door.
--   * Why only parent_agent_id: it is the ONE cascading foreign key on agent_imports (imported_agent_id and the agent_org_grants
--     key are ON DELETE RESTRICT, so those deletes refuse instead of removing an edge). A new cascading key would need a case here.
CREATE OR REPLACE FUNCTION hadron_grant_import_parent_gone() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM agents WHERE id = OLD.parent_agent_id) THEN
    RETURN NULL;
  END IF;
  -- Fence a CONCURRENT agent-grant create (SEC10, #4697): create and the insert guard hold this agent row FOR SHARE, so taking it
  -- FOR NO KEY UPDATE first waits for an uncommitted create to commit, and the next statement (a fresh READ COMMITTED snapshot)
  -- then sees that grant. Same order as create: the agent row, then the grants. FOR NO KEY UPDATE leaves foreign-key checks
  -- (FOR KEY SHARE) alone. The #4172 code doors share this gap (agents FOR SHARE only): a follow-up, not widened here.
  PERFORM 1 FROM agents WHERE id = OLD.imported_agent_id FOR NO KEY UPDATE;
  PERFORM 1 FROM grants
   WHERE agent_id = OLD.imported_agent_id AND holder_departed_at IS NULL AND revoked_at IS NULL AND secret_deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM apps a WHERE a.id = grants.app_id)
     AND NOT hadron_agent_installed_in_app(grants.app_id, grants.agent_id)
   ORDER BY id FOR UPDATE;
  -- #4180: the cause is the importer's hard delete; an imported agent that is itself already deleted records that instead.
  UPDATE grants SET holder_departed_at = (clock_timestamp() AT TIME ZONE 'UTC'), updated_at = (clock_timestamp() AT TIME ZONE 'UTC'),
       holder_departure_reason = hadron_fit_departure_cause('AGENT_IMPORTER_DELETED', NULL, NULL, grants.agent_id)
   WHERE agent_id = OLD.imported_agent_id AND holder_departed_at IS NULL AND revoked_at IS NULL AND secret_deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM apps a WHERE a.id = grants.app_id)
     AND NOT hadron_agent_installed_in_app(grants.app_id, grants.agent_id)
     AND NOT (activated_at IS NOT NULL AND ((expires_at IS NOT NULL AND expires_at <= (clock_timestamp() AT TIME ZONE 'UTC'))
       OR (max_uses IS NOT NULL AND use_count >= max_uses)
       OR EXISTS (SELECT 1 FROM actions x WHERE x.name = grants.action
            AND ((x.max_uses IS NOT NULL AND grants.use_count >= x.max_uses)
              OR (x.lifetime_seconds IS NOT NULL
                  AND grants.activated_at + make_interval(secs => x.lifetime_seconds) <= (clock_timestamp() AT TIME ZONE 'UTC'))))));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS agent_imports_grant_parent_gone ON agent_imports;
CREATE TRIGGER agent_imports_grant_parent_gone AFTER DELETE ON agent_imports
FOR EACH ROW EXECUTE FUNCTION hadron_grant_import_parent_gone();

-- GRANT EVENTS. Each event is bound to its grant's App at insert: the grant must exist and be in the event's App (#3690;
-- the event's own app_id carries the cascade, so an event naming another App's grant would outlive, or be deleted with, the wrong one).
-- Append-only: no UPDATE but the one blanking of a use's note (#6518, below; an INSERT ... ON CONFLICT DO UPDATE rewrite is an UPDATE), and a DELETE only
-- once the App is gone. Actor, worker, session and run ids carry no foreign key: sealed history (mergeUsers leaves the
-- actors alone; worker and session ids are fenced at write time by the #1162 migration).
ALTER TABLE grant_events DROP CONSTRAINT IF EXISTS chk_grant_events_shape;
ALTER TABLE grant_events ADD CONSTRAINT chk_grant_events_shape CHECK (
  action IN ('CREATE', 'ACTIVATE', 'REVOKE', 'WITHDRAW', 'USE') AND grant_id <> '' AND (actor_user_id IS NULL OR actor_user_id <> '')
  -- #4767 (R6): a WITHDRAW event attributes its act — a person, or the run that made it the agent's (Beatrix P3-1 on #4803,
  -- the event half of the row's run-made-only marker above). endGrant is the one writer and always names one of the two.
  AND (action <> 'WITHDRAW' OR actor_user_id IS NOT NULL OR run_id IS NOT NULL)
  -- #6405 (cor:acl:140:03, the use-recording door): the agent's own words about the act it is about to do, on a USE event only, 1 to 500
  -- characters. Never a secret (the door's contract); the bound is the database's, so no writer can store an essay.
  AND (detail IS NULL OR (action = 'USE' AND char_length(detail) BETWEEN 1 AND 500))
  -- #6518 (cor:acl:140:03, QHM answer A): a blanked note is stamped on its own USE event, when and by whom: both or neither, only on a
  -- USE event, only with the note gone, and a blanker that is not empty.
  AND ((detail_blanked_at IS NULL) = (detail_blanked_by_user_id IS NULL))
  AND (detail_blanked_at IS NULL OR (action = 'USE' AND detail IS NULL AND detail_blanked_by_user_id <> ''))
);
-- #6518 (cor:acl:140:03, QHB answer A: "a manager may blank one note; the event and the count stay and the blanking is recorded"):
-- exactly ONE UPDATE is admitted, blanking a USE event's note. `detail` goes from a value to NULL while both blanking columns go
-- from NULL to a value in the same statement, and nothing else moves: every other column, present or added later, is compared as
-- the row minus those three, so a new column is sealed without editing this function. The time is the database clock, whatever
-- the statement wrote. A blanked event never moves again (its stamps are no longer NULL). Every other UPDATE is refused.
CREATE OR REPLACE FUNCTION hadron_append_only_grant_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM apps WHERE id = OLD.app_id) THEN
      RAISE EXCEPTION 'grant events are append-only' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.action = 'USE' AND OLD.detail IS NOT NULL AND NEW.detail IS NULL
     AND OLD.detail_blanked_at IS NULL AND OLD.detail_blanked_by_user_id IS NULL
     AND NEW.detail_blanked_at IS NOT NULL AND NEW.detail_blanked_by_user_id IS NOT NULL
     AND (to_jsonb(NEW) - 'detail' - 'detail_blanked_at' - 'detail_blanked_by_user_id')
       = (to_jsonb(OLD) - 'detail' - 'detail_blanked_at' - 'detail_blanked_by_user_id') THEN
    NEW.detail_blanked_at := (clock_timestamp() AT TIME ZONE 'UTC');
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'grant events are append-only' USING ERRCODE = '23514';
END $$;
CREATE OR REPLACE FUNCTION hadron_bind_grant_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM grants g WHERE g.id = NEW.grant_id AND g.app_id = NEW.app_id) THEN
    RAISE EXCEPTION 'a grant event must name a grant of its own App' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS grant_events_bind_app ON grant_events;
CREATE TRIGGER grant_events_bind_app BEFORE INSERT ON grant_events
FOR EACH ROW EXECUTE FUNCTION hadron_bind_grant_event();
DROP TRIGGER IF EXISTS grant_events_append_only ON grant_events;
CREATE TRIGGER grant_events_append_only BEFORE UPDATE OR DELETE ON grant_events
FOR EACH ROW EXECUTE FUNCTION hadron_append_only_grant_event();

-- ACTIONS. Written only by the deploy-time upsert (src/lib/grants/actions.ts); this CHECK keeps a row well formed.
ALTER TABLE actions DROP CONSTRAINT IF EXISTS chk_actions_shape;
ALTER TABLE actions ADD CONSTRAINT chk_actions_shape CHECK (
  name <> '' AND source <> '' AND issuer_rule <> '' AND summary_template <> '' AND
  enforcement IN ('SERVER', 'CREDENTIAL', 'HARNESS_INSTRUCTION', 'RECORDED_ONLY') AND
  (max_uses IS NULL OR max_uses > 0) AND (lifetime_seconds IS NULL OR lifetime_seconds > 0)
);
