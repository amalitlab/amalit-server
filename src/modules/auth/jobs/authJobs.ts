/**
 * `auth`'s background jobs (hadron-server#6899), in the order the server starts them: the manifest's `jobs`
 * (`module.ts`). Each is off in tests and behind its own switch, as it was in `src/composition/server.ts`; the
 * composition starts the list in one loop and starts nothing whose {@link ModuleJob.disabledReason} is not `null`.
 */
import type { ModuleJob } from '../../../shared/lib/moduleManifest.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanupRateBuckets } from '../lib/rateLimit/index.js';
import { startRateBucketCleanupLoop } from '../lib/rateLimit/maintenance.js';
import { signingSurfacePolicy } from '../lib/signing/surface.js';
import { startSignInRemovalLoop } from './applySignInRemovals.js';
import { startOauthClientGcLoop } from './gcOauthClients.js';
import { startPasskeyRegistrationNoticeLoop } from './sendPasskeyRegistrationNotices.js';
import { startUserDeletionNoticeLoop } from './sendUserDeletionNotices.js';
import { startMergeConsentSweepLoop } from './sweepMergeConsents.js';
import { startPasskeyCeremonySweepLoop } from './sweepPasskeyCeremonies.js';

/** Off in tests; otherwise off when `flag` is `true`. */
function offInTestsOr(flag?: string): () => string | null {
  return () => {
    if (process.env.NODE_ENV === 'test') return 'NODE_ENV=test';
    if (flag !== undefined && process.env[flag] === 'true') return `${flag}=true`;
    return null;
  };
}

export const authJobs: readonly ModuleJob[] = [
  {
    // #1793: bounded inactive-counter retention, identical with/without the optional bus.
    name: 'rateBucketCleanup',
    disabledReason: offInTestsOr(),
    start: () => {
      startRateBucketCleanupLoop(() => cleanupRateBuckets(db), (error) => {
        const raw = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        const code = typeof raw === 'string' && /^(P\d{4}|[0-9A-Z]{5})$/.test(raw) ? raw : 'UNKNOWN';
        console.error('rate-limit cleanup failed', { code });
      });
    },
  },
  {
    // #1770 — retention for account-merge consent requests: a retired request is deleted 30 days after the later of
    // its expiry and consumption (cor:api:010:02), in bounded batches. Live proofs and sealed receipts stay.
    name: 'mergeConsentSweep',
    disabledReason: offInTestsOr('DISABLE_MERGE_CONSENT_SWEEP'),
    start: () => { startMergeConsentSweepLoop(db); },
  },
  {
    // #3122: transient passkey/signing ceremonies; independent of feature flags so old rows still retire. An invalid
    // retention setting refuses the server's start.
    name: 'passkeyCeremonySweep',
    disabledReason: offInTestsOr('DISABLE_PASSKEY_CEREMONY_SWEEP'),
    start: () => { startPasskeyCeremonySweepLoop(db); },
  },
  {
    // #155 — collect unused DCR OAuth clients 7 days past their expiry (soft delete). Dry run, logging the count it
    // would collect, until OAUTH_CLIENT_GC_ENABLED=true (R220).
    name: 'oauthClientGc',
    disabledReason: offInTestsOr('DISABLE_OAUTH_CLIENT_GC'),
    start: () => { startOauthClientGcLoop(db); },
  },
  {
    // #1647 — resume pending notices of admin-initiated account erasures (restart-safe outbox).
    name: 'userDeletionNotices',
    disabledReason: offInTestsOr('DISABLE_USER_DELETION_NOTICES'),
    start: () => { startUserDeletionNoticeLoop(db); },
  },
  {
    // #1631 PR2 — send every passkey registration's email notice (restart-safe outbox). Dark with the registration
    // switch: nothing registers while it is off, so the loop doesn't run either.
    name: 'passkeyRegistrationNotices',
    disabledReason: () => offInTestsOr()() ?? (signingSurfacePolicy().registration ? null : 'passkey registration is off'),
    start: () => { startPasskeyRegistrationNoticeLoop(db); },
  },
  {
    // amalit-server#9907 slice B: support's sign-in removals take effect once their notice period has passed, or are dropped
    // when the account no longer allows it. Started last, after the notice sender it waits for.
    name: 'signInRemovals',
    disabledReason: offInTestsOr('DISABLE_SIGN_IN_REMOVALS'),
    start: () => { startSignInRemovalLoop(db); },
  },
];
