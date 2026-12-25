-- #1880 (S3 of the server slice of #6369): a worker session's credential may be accepted at the token step, behind a switch
-- that is off. The moment of the FIRST switch-on is kept here once per platform, and it ends every credential issued
-- before it, so the closed set of end reasons gains one.
-- expand-safe: the previous image runs against this schema (a new, empty table it never reads, and a CHECK that admits one
-- more value, which the previous image never writes). Nothing here refuses on data (every stored reason is in the wider
-- set): no prod-preflight.

-- CreateTable
CREATE TABLE "worker_session_credential_switch_on" (
    "id" TEXT NOT NULL,
    "first_on_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "worker_session_credential_switch_on_pkey" PRIMARY KEY ("id")
);

-- The closed sets, and a revocation that is set whole or not at all.
ALTER TABLE worker_session_credentials DROP CONSTRAINT IF EXISTS chk_worker_session_credential_shape;
ALTER TABLE worker_session_credentials ADD CONSTRAINT chk_worker_session_credential_shape CHECK (
  issued_via IN ('bind')
  AND (
    (lineage_kind = 'user-api-key' AND lineage_user_api_key_id IS NOT NULL)
    OR (lineage_kind = 'sign-in' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NOT NULL)
    OR (lineage_kind = 'token' AND lineage_user_api_key_id IS NULL AND lineage_sign_in_id IS NULL)
  )
  AND (revoked_at IS NULL) = (revoked_reason IS NULL)
  AND (revoked_reason IS NULL OR revoked_reason IN (
    'session-ended', 'session-deleted', 'session-expired', 'session-rebound', 'worker-retired', 'hold-changed',
    'holder-deleted', 'holder-may-not-hold', 'lineage-withdrawn', 'issued-before-switch-on'))
  AND key_hash ~ '^[0-9a-f]{64}$'
  AND length(key_preview) = 4
);

-- The first switch-on is one row, written once: a changed or removed one would end every live credential again.
ALTER TABLE worker_session_credential_switch_on DROP CONSTRAINT IF EXISTS chk_worker_session_credential_switch_on_single;
ALTER TABLE worker_session_credential_switch_on ADD CONSTRAINT chk_worker_session_credential_switch_on_single CHECK (id = 'platform');
