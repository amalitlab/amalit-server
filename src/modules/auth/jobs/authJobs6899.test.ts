/**
 * hadron-server#6899: `auth`'s jobs, as its manifest lists them, keep the order and the switches they had in
 * `src/composition/server.ts`: off in tests, otherwise off only when their own switch is `true`. The passkey
 * registration notices run only while passkey registration is on.
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { authModule } from '../module.js';
import { authJobs } from './authJobs.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanupRateBuckets } from '../lib/rateLimit/index.js';
import { startRateBucketCleanupLoop } from '../lib/rateLimit/maintenance.js';
import { startSignInRemovalLoop } from './applySignInRemovals.js';
import { startOauthClientGcLoop } from './gcOauthClients.js';
import { startPasskeyRegistrationNoticeLoop } from './sendPasskeyRegistrationNotices.js';
import { startUserDeletionNoticeLoop } from './sendUserDeletionNotices.js';
import { startMergeConsentSweepLoop } from './sweepMergeConsents.js';
import { startPasskeyCeremonySweepLoop } from './sweepPasskeyCeremonies.js';

// #7697: the loop starters are mocked, so a job's `start()` is called and the loop it calls is read off the mock, not off the source text.
vi.mock('../lib/rateLimit/index.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../lib/rateLimit/index.js')>()), cleanupRateBuckets: vi.fn(async () => ({ count: 0 })) }));
vi.mock('../lib/rateLimit/maintenance.js', () => ({ startRateBucketCleanupLoop: vi.fn() }));
vi.mock('./applySignInRemovals.js', () => ({ startSignInRemovalLoop: vi.fn() }));
vi.mock('./gcOauthClients.js', () => ({ startOauthClientGcLoop: vi.fn() }));
vi.mock('./sendPasskeyRegistrationNotices.js', () => ({ startPasskeyRegistrationNoticeLoop: vi.fn() }));
vi.mock('./sendUserDeletionNotices.js', () => ({ startUserDeletionNoticeLoop: vi.fn() }));
vi.mock('./sweepMergeConsents.js', () => ({ startMergeConsentSweepLoop: vi.fn() }));
vi.mock('./sweepPasskeyCeremonies.js', () => ({ startPasskeyCeremonySweepLoop: vi.fn() }));

afterEach(() => { vi.unstubAllEnvs(); });

/** Each job: its own switch, and the loop its start calls. */
const JOBS: Record<string, { flag: string | null; starts: Mock }> = {
  rateBucketCleanup: { flag: null, starts: vi.mocked(startRateBucketCleanupLoop) },
  mergeConsentSweep: { flag: 'DISABLE_MERGE_CONSENT_SWEEP', starts: vi.mocked(startMergeConsentSweepLoop) },
  passkeyCeremonySweep: { flag: 'DISABLE_PASSKEY_CEREMONY_SWEEP', starts: vi.mocked(startPasskeyCeremonySweepLoop) },
  oauthClientGc: { flag: 'DISABLE_OAUTH_CLIENT_GC', starts: vi.mocked(startOauthClientGcLoop) },
  userDeletionNotices: { flag: 'DISABLE_USER_DELETION_NOTICES', starts: vi.mocked(startUserDeletionNoticeLoop) },
  passkeyRegistrationNotices: { flag: null, starts: vi.mocked(startPasskeyRegistrationNoticeLoop) },
  // amalit-server#9907 slice B.
  signInRemovals: { flag: 'DISABLE_SIGN_IN_REMOVALS', starts: vi.mocked(startSignInRemovalLoop) },
};
const FLAGS = Object.values(JOBS).flatMap(({ flag }) => (flag ? [flag] : []));

function outsideTests(): void {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  for (const flag of FLAGS) vi.stubEnv(flag, '');
}

describe('#6899 auth\'s jobs', () => {
  it('are the six the server started, in the same order, then the removals of #9907, and the manifest carries them', () => {
    expect(authJobs.map((j) => j.name)).toEqual(Object.keys(JOBS));
    expect(authModule.jobs).toBe(authJobs);
  });

  it('each starts its own loop, and no other, as server.ts did', async () => {
    for (const job of authJobs) {
      for (const { starts } of Object.values(JOBS)) starts.mockClear();
      await job.start();
      const called = Object.entries(JOBS).filter(([, { starts }]) => starts.mock.calls.length > 0).map(([name]) => name);
      expect(called, job.name).toEqual([job.name]);
      expect(JOBS[job.name].starts, job.name).toHaveBeenCalledTimes(1);
    }
  });

  it('each hands its loop the database client, and the rate bucket cleanup calls its callback with cleanupRateBuckets (#8249)', async () => {
    for (const job of authJobs) {
      if (job.name === 'rateBucketCleanup') continue;
      const { starts } = JOBS[job.name];
      starts.mockClear();
      await job.start();
      expect(starts, job.name).toHaveBeenCalledWith(db);
    }
    const starts = JOBS.rateBucketCleanup.starts;
    starts.mockClear();
    await authJobs.find((j) => j.name === 'rateBucketCleanup')!.start();
    const [clean, onError] = starts.mock.calls[0] as [() => Promise<unknown>, (error: unknown) => void];
    vi.mocked(cleanupRateBuckets).mockClear();
    await clean();
    expect(cleanupRateBuckets).toHaveBeenCalledExactlyOnceWith(db);
    expect(onError).toBeTypeOf('function');
  });

  it('are all off in tests', () => {
    outsideTests();
    vi.stubEnv('NODE_ENV', 'test');
    for (const job of authJobs) expect(job.disabledReason(), job.name).toBe('NODE_ENV=test');
  });

  it('outside tests, each is off only when its own switch is true', () => {
    outsideTests();
    for (const job of authJobs) {
      expect(job.disabledReason(), job.name).toBeNull();
      for (const flag of FLAGS) {
        vi.stubEnv(flag, 'true');
        expect(job.disabledReason(), `${job.name} with ${flag}`).toBe(flag === JOBS[job.name].flag ? `${flag}=true` : null);
        vi.stubEnv(flag, 'false');
        expect(job.disabledReason(), `${job.name} with ${flag}=false`).toBeNull();
        vi.stubEnv(flag, '');
      }
    }
  });

  it.each(['PASSKEY_SIGNING_ENABLED', 'PASSKEY_REGISTRATION_ENABLED'])('the registration notices are off without %s, and no other job is', (name) => {
    outsideTests();
    vi.stubEnv(name, '');
    expect(authJobs.filter((j) => j.disabledReason() !== null).map((j) => j.name)).toEqual(['passkeyRegistrationNotices']);
  });
});
