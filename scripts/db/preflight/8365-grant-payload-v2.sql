-- amalit-server#8365 follow-up: read-only production preflight for the flip of new one-grant signing requests to
-- amalit-grant-signature-v2, and for the one-time end of open v1 requests (scripts/db/end-pre-v2-grant-signing-requests-8365.ts,
-- QALP = A). Counts and catalog facts only; no ids, no names, no content. Run it before the deploy and again before the end step.
--   open_v1_one_grant      : open one-grant requests on either v1 tag: the requests the end step will end (before the deploy:
--                            the requests the flip leaves mid-flight; they still complete on v1 bytes until the end step).
--   open_v2_one_grant      : open one-grant v2 requests: 0 before the flip's deploy (no image pins v2 yet).
--   v1_created_last_hour   : one-grant v1 requests created in the last hour: after the flip's deploy has finished it must be 0
--                            before the end step runs (the step itself refuses on any made after --flip-deployed-at).
--   signatures_v1, signatures_v2, v2_without_nonce : records by tag; v2_without_nonce is 0 (CHECK chk_grant_signature_shape).
--   attempt_nonce_col, v2_in_request_check : 1 each, #9224's migration (20261228200000) is applied.
SELECT
  (SELECT count(*) FROM grant_signing_requests
     WHERE state = 'open' AND selection_id IS NULL
       AND payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1'))              AS open_v1_one_grant,
  (SELECT count(*) FROM grant_signing_requests
     WHERE state = 'open' AND payload_version = 'amalit-grant-signature-v2')                         AS open_v2_one_grant,
  (SELECT count(*) FROM grant_signing_requests
     WHERE selection_id IS NULL AND payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1')
       AND created_at >= (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour')                 AS v1_created_last_hour,
  (SELECT count(*) FROM grant_signatures
     WHERE payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1'))             AS signatures_v1,
  (SELECT count(*) FROM grant_signatures WHERE payload_version = 'amalit-grant-signature-v2')        AS signatures_v2,
  (SELECT count(*) FROM grant_signatures
     WHERE payload_version = 'amalit-grant-signature-v2' AND attempt_nonce IS NULL)                  AS v2_without_nonce,
  (SELECT count(*) FROM information_schema.columns
     WHERE table_name = 'grant_signatures' AND column_name = 'attempt_nonce')                        AS attempt_nonce_col,
  (SELECT count(*) FROM pg_constraint
     WHERE conname = 'chk_grant_signing_request_shape'
       AND pg_get_constraintdef(oid) LIKE '%amalit-grant-signature-v2%')                             AS v2_in_request_check;
