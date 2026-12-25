import { beforeEach, afterEach, afterAll, describe, it, expect, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { DEFAULTS, RATE_CLASSES, RATE_CREDENTIALS_MODE_REFUSAL, RateConfigurationError } from './config.js';
import { assertRateReadiness, seedRateConfig, type RateTx } from './index.js';

/**
 * #8333 (gate: option 1, an env-selected seed mode and nothing wider): RATE_LIMIT_CREDENTIALS_MODE chooses the mode the
 * CREDENTIALS policy row is CREATED with. Unset seeds LOG_ONLY, as before; an existing row is never changed; any other
 * value refuses readiness like a malformed RATE_LIMIT_<CLASS>_<DIM>. Only the mode: the limits stay the built-in ones.
 */
const ring = { current: 'old', keys: { old: '1'.repeat(64) } };
const row = (fieldClass: string) => db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass } });
const fresh = async () => { await cleanDb(db); };

// #8341: the "unset" case must not inherit a RATE_LIMIT_CREDENTIALS_MODE from the shell or CI; clear it (restored by unstubAllEnvs).
beforeEach(async () => {
  vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring));
  vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', undefined);
  await fresh();
});
afterEach(() => vi.unstubAllEnvs());
// #6357: the manifest written under this file's keyring must not outlive the file.
afterAll(async () => { await cleanDb(db); });

describe('#8333 CREDENTIALS seed mode', () => {
  it('unset seeds LOG_ONLY with the built-in limits, as before', async () => {
    await assertRateReadiness(db);
    const p = await row('CREDENTIALS');
    expect(p.enforcementMode).toBe('LOG_ONLY');
    expect([p.principalLimit, p.keyLimit, p.ipLimit, p.windowSeconds]).toEqual([30, 30, 60, 900]);
  });

  it('ENFORCING seeds the CREDENTIALS row ENFORCING with 30/30/60 per 900 s, and no other class', async () => {
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'ENFORCING');
    await assertRateReadiness(db);
    const p = await row('CREDENTIALS');
    expect(p.enforcementMode).toBe('ENFORCING');
    expect([p.principalLimit, p.keyLimit, p.ipLimit, p.windowSeconds]).toEqual([30, 30, 60, 900]);
    expect(DEFAULTS.CREDENTIALS).toEqual({ windowSeconds: 900, principalLimit: 30, keyLimit: 30, ipLimit: 60 });
    for (const fieldClass of RATE_CLASSES.filter(c => c !== 'CREDENTIALS')) {
      expect((await row(fieldClass)).enforcementMode).toBe('LOG_ONLY');
    }
  });

  it('LOG_ONLY set explicitly seeds LOG_ONLY', async () => {
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'LOG_ONLY');
    await assertRateReadiness(db);
    expect((await row('CREDENTIALS')).enforcementMode).toBe('LOG_ONLY');
  });

  it('an existing row is never changed, either way', async () => {
    await assertRateReadiness(db);
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'ENFORCING');
    await assertRateReadiness(db);
    const kept = await row('CREDENTIALS');
    expect(kept.enforcementMode).toBe('LOG_ONLY');
    expect(kept.version).toBe(1);

    await fresh();
    await assertRateReadiness(db);
    await db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data: { enforcementMode: 'ENFORCING', principalLimit: 7 } });
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'LOG_ONLY');
    await assertRateReadiness(db);
    const operator = await row('CREDENTIALS');
    expect([operator.enforcementMode, operator.principalLimit]).toEqual(['ENFORCING', 7]);
  });

  it.each(['', 'enforcing', 'ENFORCE', ' ENFORCING', 'LOG_ONLY,ENFORCING'])('%j refuses readiness on a fresh database and writes no row', async (bad) => {
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', bad);
    const refusal = assertRateReadiness(db);
    await expect(refusal).rejects.toBeInstanceOf(RateConfigurationError);
    await expect(assertRateReadiness(db)).rejects.toThrow(RATE_CREDENTIALS_MODE_REFUSAL);
    expect(await db.rateLimitPolicy.count()).toBe(0);
    expect(await db.rateLimitManifest.count()).toBe(0);
  });

  it('the value is judged before the first write, so even outside a transaction nothing is seeded', async () => {
    // assertRateReadiness runs seedRateConfig in one transaction, whose rollback would hide a late check; a direct call
    // on the client (as resolvers.attachUserOwner5584.test.ts makes) shows where the check sits.
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'ENFORCE');
    await expect(seedRateConfig(db as unknown as RateTx)).rejects.toThrow(RATE_CREDENTIALS_MODE_REFUSAL);
    expect(await db.rateLimitManifest.count()).toBe(0);
    expect(await db.rateLimitPolicy.count()).toBe(0);
  });

  it('an invalid value refuses readiness on a seeded database too, and the message never echoes it', async () => {
    await assertRateReadiness(db);
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'secret-ish-typo');
    const error = await assertRateReadiness(db).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(RateConfigurationError);
    expect(String((error as Error).message)).not.toContain('secret-ish-typo');
    expect((await row('CREDENTIALS')).enforcementMode).toBe('LOG_ONLY');
  });
});
