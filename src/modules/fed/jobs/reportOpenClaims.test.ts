/**
 * amalit-server#8927 (S3b) — the job that reports the open claims: its selection, its switch and its lock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';
import { fedJobs } from './fedJobs.js';
import { reportOpenClaims, REPORT_OPEN_CLAIMS_LOCK } from './reportOpenClaims.js';
import { withSweepLock } from '../../../shared/lib/sweepLock.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

async function openClaim(email: string, ageSeconds: number) {
  fake.failNext('/v1/names/commit', 'network');
  await provisionEmailUser(db, email);
  const row = (await db.registryClaim.findMany({ orderBy: { createdAt: 'desc' } }))[0]!;
  await db.registryClaim.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - ageSeconds * 1000) } });
  return row;
}

describe('reportOpenClaims', () => {
  it('it skips claims younger than 15 seconds and reports older ones, oldest first', async () => {
    const young = await openClaim('young8927@example.test', 5);
    const old = await openClaim('old8927@example.test', 60);
    const out = await reportOpenClaims(db);
    expect(out).toEqual({ ran: true, value: { reported: 1 } });
    expect(await db.registryClaim.findMany({ select: { id: true } })).toEqual([{ id: young.id }]);
    expect(await db.registryClaim.count({ where: { id: old.id } })).toBe(0);
  });

  it('it leaves a stuck claim alone', async () => {
    const row = await openClaim('stuck8927j@example.test', 60);
    await db.registryClaim.update({ where: { id: row.id }, data: { stuckAt: new Date() } });
    expect(await reportOpenClaims(db)).toEqual({ ran: true, value: {} });
    expect(await db.registryClaim.count()).toBe(1);
  });

  it('it is disabled on an island, and in tests', () => {
    const job = fedJobs.find((j) => j.name === 'reportOpenClaims')!;
    expect(job.disabledReason()).toBe('NODE_ENV=test');
    vi.stubEnv('NODE_ENV', 'production');
    expect(job.disabledReason()).toBeNull();
    vi.stubEnv('REGISTRY_URL', '');
    vi.stubEnv('REGISTRY_SERVER_ID', '');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', '');
    expect(job.disabledReason()).toBe('no registry is configured');
  });

  it('two hosts: one runs it', async () => {
    await openClaim('two8927@example.test', 60);
    const held = await withSweepLock(REPORT_OPEN_CLAIMS_LOCK, async () => reportOpenClaims(db));
    expect(held.ran && held.value).toEqual({ ran: false });
    expect(await db.registryClaim.count()).toBe(1);
  });
});
