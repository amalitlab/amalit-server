/**
 * amalit-server#8924 — a server whose registry settings are gone but whose database holds receipts or open claims has joined a
 * registry: production refuses to boot, naming the three settings; elsewhere it logs and boots; an island with no rows boots.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { assertNoRegistryRowsWithoutSettings } from '../../modules/fed/lib/registryBootCheck.js';
import { createServer } from '../server.js';
import { createMemoryOnlyServer } from '../memoryOnly/server.js';

// #9733: the last test's registry rows would stay in this worker's database for the next file (a server started there refuses to boot).
afterAll(async () => { await cleanDb(db); });
beforeEach(async () => {
  await cleanDb(db);
  for (const n of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(n, '');
});
afterEach(() => vi.unstubAllEnvs());

const addClaim = () => db.registryClaim.create({ data: { reservation: 'tok-8924', name: 'boot8924', kind: 'user' } });
const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;

describe('the registry boot check', () => {
  it('an island with no rows boots (production too)', async () => {
    await expect(assertNoRegistryRowsWithoutSettings(db, prod)).resolves.toBeUndefined();
    await expect(createServer()).resolves.toBeDefined();
  });

  it('production refuses on an open claim and names the three settings', async () => {
    await addClaim();
    const error = await assertNoRegistryRowsWithoutSettings(db, prod).then(() => null, (e: Error) => e);
    expect(error?.message).toContain('REGISTRY_URL');
    expect(error?.message).toContain('REGISTRY_SERVER_ID');
    expect(error?.message).toContain('REGISTRY_SERVER_KEYRING');
    expect(error?.message).toContain('joined the registry');
  });

  it('production refuses on a receipt too', async () => {
    const p = await db.principal.create({ data: { kind: 'user', name: 'boot8924r', status: 'active' } as never });
    await db.registryReceipt.create({ data: { principalId: p.id, receipt: 'x.y.z', hops: [], holderServer: 'eu' } });
    await expect(assertNoRegistryRowsWithoutSettings(db, prod)).rejects.toThrow('REGISTRY_URL');
  });

  it('outside production it logs the same line and boots', async () => {
    await addClaim();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(assertNoRegistryRowsWithoutSettings(db, { NODE_ENV: 'test' } as NodeJS.ProcessEnv)).resolves.toBeUndefined();
    expect(warn.mock.calls.flat().join(' ')).toContain('REGISTRY_SERVER_KEYRING');
    // The call site: createServer itself runs the check (a mutant that drops the call from server.ts must fail here).
    warn.mockClear();
    await expect(createServer()).resolves.toBeDefined();
    expect(warn.mock.calls.flat().join(' ')).toContain('registry.settings_missing');
    warn.mockRestore();
  });

  it('a read that throws refuses the start, in production and outside it', async () => {
    const broken = { registryReceipt: { findFirst: async () => { throw new Error('db down'); } }, registryClaim: { findFirst: async () => null } } as never;
    await expect(assertNoRegistryRowsWithoutSettings(broken, prod)).rejects.toThrow('db down');
    await expect(assertNoRegistryRowsWithoutSettings(broken, { NODE_ENV: 'test' } as NodeJS.ProcessEnv)).rejects.toThrow('db down');
  });

  it('the memory-only server keeps booting', async () => {
    await addClaim();
    await expect(createMemoryOnlyServer()).resolves.toBeDefined();
  });
});
