import { beforeEach, afterEach, afterAll, describe, it, expect, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { RATE_CLASSES, RateConfigurationError } from './config.js';
import { assertRateReadiness, checkRateConfiguration, seedRateConfig } from './index.js';

/**
 * #9631 (gate condition 1): readiness requires every class this release knows, and ignores a policy row of a class it does not know.
 * The next release adds a class and its row by a migration; the release before it, run against that table (a rolling deploy, a rollback),
 * must still serve. Before this, `seedRateConfig` and `checkRateConfiguration` refused when the number of rows differed from the number of classes.
 */
const ring = { current: 'old', keys: { old: '1'.repeat(64) } };
beforeEach(async () => { vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring)); await cleanDb(db); await assertRateReadiness(db); });
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => { await cleanDb(db); });

/** A row of a class a later release adds: valid as that release defines it (900 s window, log-only). */
const addUnknownRow = (fieldClass = 'SESSION_CREDENTIALS') => db.$executeRaw`
  INSERT INTO rate_limit_policies (field_class, principal_limit, key_limit, ip_limit, window_seconds, retention_seconds, enforcement_mode)
  VALUES (${fieldClass}, 200, 200, 400, 900, 86400, 'LOG_ONLY')`;

describe('#9631 a table with a row of a class this release does not know', () => {
  it('boot readiness passes', async () => {
    await addUnknownRow();
    await expect(assertRateReadiness(db)).resolves.toBeUndefined();
  });
  it('the read-only readiness check passes', async () => {
    await addUnknownRow();
    await expect(checkRateConfiguration(db)).resolves.toBeUndefined();
  });
  it('seedRateConfig leaves the row as it was', async () => {
    await addUnknownRow();
    await db.$transaction(seedRateConfig);
    expect(await db.rateLimitPolicy.count({ where: { fieldClass: 'SESSION_CREDENTIALS' } })).toBe(1);
    expect(await db.rateLimitPolicy.count()).toBe(RATE_CLASSES.length + 1);
  });
});

describe('#9631 what still refuses', () => {
  it('#9763: a fresh database (no manifest) holding only a row of an unknown class still refuses: the seed counts every row there', async () => {
    // Deliberate and unpinned until now: with no manifest this release cannot tell the row is a newer release's, so a table that is not empty is not fresh.
    await cleanDb(db);
    await addUnknownRow();
    expect(await db.rateLimitManifest.count()).toBe(0);
    await expect(db.$transaction(seedRateConfig)).rejects.toBeInstanceOf(RateConfigurationError);
    expect(await db.rateLimitManifest.count(), 'refused with nothing seeded').toBe(0);
  });
  it('a known class with no row, even when an unknown row makes the count right', async () => {
    await addUnknownRow();
    await db.$executeRaw`DELETE FROM rate_limit_policies WHERE field_class = 'OTHER_READS'`;
    await expect(assertRateReadiness(db)).rejects.toBeInstanceOf(RateConfigurationError);
    await expect(checkRateConfiguration(db)).rejects.toBeInstanceOf(RateConfigurationError);
  });
  it('a known class whose row is out of shape', async () => {
    await addUnknownRow();
    await db.$executeRaw`UPDATE rate_limit_policies SET window_seconds = 3600 WHERE field_class = 'WRITES'`;
    await expect(checkRateConfiguration(db)).rejects.toBeInstanceOf(RateConfigurationError);
  });
});
