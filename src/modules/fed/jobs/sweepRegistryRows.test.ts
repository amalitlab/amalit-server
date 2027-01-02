/** amalit-server#8922 (S2a) — expired link rows go; live ones stay; an island runs no sweep. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateServerKeyPair } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { withSweepLock } from '../../../shared/lib/sweepLock.js';
import { fedJobs } from './fedJobs.js';
import { REGISTRY_ROW_SWEEP_LOCK, runRegistryRowSweep } from './sweepRegistryRows.js';

beforeEach(async () => { await cleanDb(db); });
afterEach(() => { vi.unstubAllEnvs(); });

const pending = (jti: string, expiresAt: Date) => db.registryPendingLink.create({
  data: { jti, identityId: 'a'.repeat(32), expiresAt, linkHash: 'l', ceremonyHash: 'c', proofMethod: 'email' },
});

async function rows() {
  return {
    pending: (await db.registryPendingLink.findMany({ orderBy: { jti: 'asc' } })).map((r) => r.jti),
    used: (await db.registryUsedLinkId.findMany({ orderBy: { jti: 'asc' } })).map((r) => r.jti),
  };
}

describe('#8922 the sweep of expired registry rows', () => {
  it('expired pending links and used link ids are deleted; live ones stay', async () => {
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);
    await pending('expired', past);
    await pending('live', future);
    await db.registryUsedLinkId.createMany({ data: [{ jti: 'expired', expiresAt: past }, { jti: 'live', expiresAt: future }] });
    expect(await runRegistryRowSweep(db)).toEqual({ ran: true, value: { pendingLinks: 1, usedLinkIds: 1, refusedLinksEmptied: 0, linkProofsDeleted: 0 } });
    expect(await rows()).toEqual({ pending: ['live'], used: ['live'] });
  });

  it('#10110 BLIND F1: a proof result past its five minutes is deleted by the sweep, not only when another leg starts', async () => {
    const h = (c: string) => c.repeat(64);
    await db.linkProofResult.createMany({ data: [
      { ceremonyHash: h('a'), provider: 'google', accountId: 'g-old', expiresAt: new Date(Date.now() - 1) },
      { ceremonyHash: h('b'), provider: 'google', accountId: 'g-live', expiresAt: new Date(Date.now() + 60_000) },
    ] });
    expect(await runRegistryRowSweep(db)).toEqual({ ran: true, value: { pendingLinks: 0, usedLinkIds: 0, refusedLinksEmptied: 0, linkProofsDeleted: 1 } });
    expect((await db.linkProofResult.findMany()).map((r) => r.accountId)).toEqual(['g-live']);
  });

  it('does nothing while another process holds its lock', async () => {
    await pending('expired', new Date(Date.now() - 60_000));
    await withSweepLock(REGISTRY_ROW_SWEEP_LOCK, async () => {
      expect(await runRegistryRowSweep(db)).toEqual({ ran: false });
    });
    expect((await rows()).pending).toEqual(['expired']);
  });

  it('on an island the job is disabled', async () => {
    const [job] = fedJobs;
    expect(job.disabledReason()).toBe('NODE_ENV=test');
    vi.stubEnv('NODE_ENV', 'development');
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    expect(job.disabledReason()).toBe('no registry is configured');
    const { privateJwk, kid } = await generateServerKeyPair();
    vi.stubEnv('REGISTRY_URL', 'https://registry.example');
    vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
    vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
    expect(job.disabledReason()).toBeNull();
  });
});
