-- #8997 (S6 of #1880): a lost worker session credential is issued again by a rotation, so the closed sets each gain one
-- value: `issued_via` 'reissue' (the new credential) and `revoked_reason` 'rotated' (the one it replaced).
-- expand-safe: the previous image runs against this schema (a CHECK that admits one more value in each of two sets, which
-- the previous image never writes; no table, column or index changes). Nothing here refuses on data: every stored row
-- holds a value of the narrower sets, so it holds the wider ones. prod-preflight: required by the gate; the read-only
-- count is in the pull request.

-- #8997 (S6): a lost credential is issued again to its open session by a rotation. The new one is `reissue`; the one it
-- replaces ends as `rotated`, in the same transaction, so the session still has one live credential. Wider sets only.
ALTER TABLE worker_session_credentials DROP CONSTRAINT IF EXISTS chk_worker_session_credential_shape;
ALTER TABLE worker_session_credentials ADD CONSTRAINT chk_worker_session_credential_shape CHECK (
  issued_via IN ('bind', 'reissue')
  AND (
    (lineage_kind = 'user-api-key' AND lineage_user_api_key_id IS NOT NULL)
    OR (lineage_kind = 'sign-in' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NOT NULL)
    OR (lineage_kind = 'token' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NULL)
  )
  AND (revoked_at IS NULL) = (revoked_reason IS NULL)
  AND (revoked_reason IS NULL OR revoked_reason IN (
    'session-ended', 'session-deleted', 'session-expired', 'session-rebound', 'worker-retired', 'hold-changed',
    'holder-deleted', 'holder-may-not-hold', 'lineage-withdrawn', 'issued-before-switch-on', 'rotated'))
  AND key_hash ~ '^[0-9a-f]{64}$'
  AND length(key_preview) = 4
);
