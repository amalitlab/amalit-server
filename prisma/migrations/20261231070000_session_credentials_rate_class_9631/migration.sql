-- #9631: the sixth rate-limit class, SESSION_CREDENTIALS, for the calls that restart and resume workers
-- (redeemLaunchGrant, redeemRelaunchGrant, reissueSessionCredential, resumeSession). Log-only on every server, 200 per
-- person, 200 per key and 400 per address in 900 seconds (QAQT a).
--
-- The row is added only where the limiter has been configured (a manifest exists (rate_limit_manifests)): a database with no manifest is seeded
-- whole by the server's first boot, and a policy row with no manifest refuses readiness. Idempotent, and no other row
-- is read or changed. The release before this one ignores a row of a class it does not know (#9631, PR A).
INSERT INTO rate_limit_policies (field_class, principal_limit, key_limit, ip_limit, window_seconds, retention_seconds, enforcement_mode)
SELECT 'SESSION_CREDENTIALS', 200, 200, 400, 900, 86400, 'LOG_ONLY'
WHERE EXISTS (SELECT 1 FROM rate_limit_manifests)
ON CONFLICT (field_class) DO NOTHING;
