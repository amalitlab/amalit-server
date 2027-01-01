import { beforeEach, afterEach, afterAll, describe, it, expect, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { assertRateReadiness, seedRateConfig } from './index.js';

/**
 * #8344 (Riana's F1 on #8336, gate: Xabat's CHECKED T1): RATE_LIMIT_CREDENTIALS_MODE applies only when the CREDENTIALS
 * row is created (#8333). When it is SET and differs from the stored row's mode, boot logs one line naming the two modes
 * and nothing else; the row stays as it is. Unset or equal logs nothing. The admin read (`rateLimitPolicies`, which runs
 * seedRateConfig on every call, resolvers.rateLimit.ts) never seeds an existing row, so it logs nothing: once per boot.
 */
const ring = { current: 'old', keys: { old: '1'.repeat(64) } };
const row = () => db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'CREDENTIALS' } });
const line = (configured: string, stored: string) =>
  `rate_limit_credentials_mode_differs: RATE_LIMIT_CREDENTIALS_MODE is ${configured} but the stored CREDENTIALS policy row is ${stored}; `
  + 'the row is unchanged (the variable applies only when the row is created; change the row with setRateLimitPolicy)';
let warn: { mock: { calls: unknown[][] }; mockClear(): void; mockRestore(): void };
/** Every console.warn line about this variable: the pins count them, so an unrelated warn cannot pass or fail one. */
const modeLines = () => warn.mock.calls.map(c => c.map(String).join(' ')).filter(s => s.includes('RATE_LIMIT_CREDENTIALS_MODE'));

/** A seeded database whose CREDENTIALS row holds `stored`, written as an operator's setRateLimitPolicy would leave it. */
async function seededWith(stored: 'LOG_ONLY' | 'ENFORCING') {
  vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', undefined);
  await assertRateReadiness(db);
  await db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data: { enforcementMode: stored } });
  warn.mockClear();
}

beforeEach(async () => {
  vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring));
  vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', undefined);
  await cleanDb(db);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { warn.mockRestore(); vi.unstubAllEnvs(); });
afterAll(async () => { await cleanDb(db); });

describe('#8344 boot line when RATE_LIMIT_CREDENTIALS_MODE differs from the stored CREDENTIALS row', () => {
  it.each([['ENFORCING', 'LOG_ONLY'], ['LOG_ONLY', 'ENFORCING']] as const)(
    'set to %s over a %s row: exactly one line, naming only the two modes, and the row is unchanged', async (configured, stored) => {
      await seededWith(stored);
      const before = await row();
      vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', configured);
      await assertRateReadiness(db);
      expect(modeLines()).toEqual([line(configured, stored)]);
      const after = await row();
      expect([after.enforcementMode, after.version, after.updatedAt]).toEqual([stored, before.version, before.updatedAt]);
    });

  it('unset logs nothing, whatever the row holds', async () => {
    await seededWith('ENFORCING');
    await assertRateReadiness(db);
    expect(modeLines()).toEqual([]);
    expect((await row()).enforcementMode).toBe('ENFORCING');
  });

  it.each(['LOG_ONLY', 'ENFORCING'] as const)('set to %s over an equal row logs nothing', async (mode) => {
    await seededWith(mode);
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', mode);
    await assertRateReadiness(db);
    expect(modeLines()).toEqual([]);
  });

  it('a fresh database seeds the row from the variable and logs nothing', async () => {
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'ENFORCING');
    await assertRateReadiness(db);
    expect(modeLines()).toEqual([]);
    expect((await row()).enforcementMode).toBe('ENFORCING');
  });

  it('the admin read path (seedRateConfig in its own transaction) logs nothing and leaves the row: the line is boot only', async () => {
    await seededWith('LOG_ONLY');
    vi.stubEnv('RATE_LIMIT_CREDENTIALS_MODE', 'ENFORCING');
    await db.$transaction(seedRateConfig);
    await db.$transaction(seedRateConfig);
    expect(modeLines()).toEqual([]);
    expect((await row()).enforcementMode).toBe('LOG_ONLY');
    await assertRateReadiness(db);
    expect(modeLines()).toEqual([line('ENFORCING', 'LOG_ONLY')]);
  });
});
