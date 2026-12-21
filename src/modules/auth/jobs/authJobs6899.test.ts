/**
 * hadron-server#6899: `auth`'s jobs, as its manifest lists them, keep the order and the switches they had in
 * `src/composition/server.ts`: off in tests, otherwise off only when their own switch is `true`. The passkey
 * registration notices run only while passkey registration is on.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authModule } from '../module.js';
import { authJobs } from './authJobs.js';

afterEach(() => { vi.unstubAllEnvs(); });

/** Each job: its own switch, and the loop its start calls. */
const JOBS: Record<string, { flag: string | null; starts: string }> = {
  rateBucketCleanup: { flag: null, starts: 'startRateBucketCleanupLoop(() => cleanupRateBuckets(db)' },
  mergeConsentSweep: { flag: 'DISABLE_MERGE_CONSENT_SWEEP', starts: 'startMergeConsentSweepLoop(db)' },
  passkeyCeremonySweep: { flag: 'DISABLE_PASSKEY_CEREMONY_SWEEP', starts: 'startPasskeyCeremonySweepLoop(db)' },
  oauthClientGc: { flag: 'DISABLE_OAUTH_CLIENT_GC', starts: 'startOauthClientGcLoop(db)' },
  userDeletionNotices: { flag: 'DISABLE_USER_DELETION_NOTICES', starts: 'startUserDeletionNoticeLoop(db)' },
  passkeyRegistrationNotices: { flag: null, starts: 'startPasskeyRegistrationNoticeLoop(db)' },
};
const FLAGS = Object.values(JOBS).flatMap(({ flag }) => (flag ? [flag] : []));

function outsideTests(): void {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  for (const flag of FLAGS) vi.stubEnv(flag, '');
}

describe('#6899 auth\'s jobs', () => {
  it('are the six the server started, in the same order, and the manifest carries them', () => {
    expect(authJobs.map((j) => j.name)).toEqual(Object.keys(JOBS));
    expect(authModule.jobs).toBe(authJobs);
  });

  it('each starts its own loop, as server.ts did', () => {
    const src = readFileSync(new URL('./authJobs.ts', import.meta.url), 'utf8');
    const names = Object.keys(JOBS);
    names.forEach((name, i) => {
      const from = src.indexOf(`name: '${name}'`);
      const to = i + 1 < names.length ? src.indexOf(`name: '${names[i + 1]}'`) : src.length;
      expect(from, name).toBeGreaterThan(-1);
      expect(src.slice(from, to), name).toContain(JOBS[name].starts);
    });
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
