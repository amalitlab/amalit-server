/**
 * amalit-server#9709 item 1, on the real store (BLIND F1 and F2 of AT0.20604.1.2): the budget reaches the counter from the
 * server's own stop step, and a write that outlives the budget is ended by the budget itself (its transaction times out), so the
 * disconnect that follows the step does not wait for it.
 */
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../../../../shared/test/rateWindow.js';
import { admitRate, assertRateReadiness, configFence, rateMemoryStore, startRateMemoryCounting, startServerRateMemoryCounting, type RateMemoryHandle } from './index.js';
import type { RateMemoryStore } from './memoryCounts.js';

const ring = { current: 'old', keys: { old: '1'.repeat(64) } };
const who = { principal: 'USER:m9709', key: 'USER_KEY:m9709', ip: '192.0.2.99', internal: false };
let warn: MockInstance<typeof console.warn>;
let release: (() => void) | undefined;
let holder: Promise<void> | undefined;

/** Holds the exclusive config fence in another transaction: any rate write waits behind it. */
async function holdFence(): Promise<void> {
  let fenced!: () => void;
  const taken = new Promise<void>(r => { fenced = r; });
  const held = new Promise<void>(r => { release = r; });
  holder = db.$transaction(async tx => { await configFence(tx, true); fenced(); await held; }, { timeout: 30_000 });
  await taken;
}
const stopLines = () => warn.mock.calls.filter(c => c[0] === 'rate-limit-memory-stop-dropped');

beforeEach(async () => {
  vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring));
  await cleanDb(db);
  await assertRateReadiness(db);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => { release?.(); await holder?.catch(() => undefined); release = undefined; holder = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(async () => { await cleanDb(db); });

describe('#9709 the stop budget on the real store', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('a write that waits behind the fence is ended by the budget, not left running (the disconnect would wait for it)', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const real = rateMemoryStore(db);
    const ends: number[] = [];
    let startedAt = 0;
    const store: RateMemoryStore = {
      readPolicies: () => real.readPolicies(),
      write: async (batch, policies, options) => {
        startedAt = Date.now();
        try { await real.write(batch, policies, options); } finally { ends.push(Date.now() - startedAt); }
      },
    };
    const h: RateMemoryHandle = await startRateMemoryCounting(db, { store, settings: { intervalMs: 60_000, maxEntries: 1000, batchSize: 50 } });
    await admitRate(db, 'FAN_OUT_READS', who);
    await holdFence();
    const t0 = Date.now();
    const result = await h.stop({ budgetMs: 300 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(result.dropped).toBeGreaterThan(0);
    await vi.waitFor(() => expect(ends).toHaveLength(1), { timeout: 3000, interval: 50 }); // the write ended on its own, long before the fence is released
    expect(ends[0]!).toBeLessThan(1500);
    expect(stopLines()).toHaveLength(1);
  });

  it('the server\'s stop step passes its budget to the counter, and without one it writes everything', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const step = await startServerRateMemoryCounting(db);
    await admitRate(db, 'FAN_OUT_READS', who);
    await holdFence();
    const t0 = Date.now();
    expect(await step(200)).toBe('ok'); // dropped inside the budget is not a failed step
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(stopLines()).toHaveLength(1);
    expect(stopLines()[0]![1]).toMatchObject({ budgetMs: 200 });
    expect(await db.rateLimitBucket.count()).toBe(0);
  });

  it('the same step with no budget waits for the fence and writes the counts', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const step = await startServerRateMemoryCounting(db);
    await admitRate(db, 'FAN_OUT_READS', who);
    expect(await step()).toBe('ok');
    expect(stopLines()).toEqual([]);
    expect(await db.rateLimitBucket.count()).toBeGreaterThan(0);
  });
  it('the timeouts a budgeted write sets end with its transaction: the connection is back to its defaults after the commit (#9750 item 1)', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    // One connection only, so the read after the write is on the connection the write used.
    const url = new URL(process.env.DATABASE_URL as string);
    url.searchParams.set('connection_limit', '1');
    const one = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      const h: RateMemoryHandle = await startRateMemoryCounting(db, { store: rateMemoryStore(one), settings: { intervalMs: 60_000, maxEntries: 1000, batchSize: 50 } });
      await admitRate(db, 'FAN_OUT_READS', who);
      const before = await one.$queryRaw<Array<{ s: string; l: string }>>`SELECT current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l`;
      const result = await h.stop({ budgetMs: 5000 });
      expect(result.written).toBeGreaterThan(0); // the budgeted write ran and committed
      const after = await one.$queryRaw<Array<{ s: string; l: string }>>`SELECT current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l`;
      expect(after).toEqual(before);
      expect(after[0]!.s).not.toMatch(/^[1-9]\d*(ms)?$/); // not the budget's few seconds
    } finally { await one.$disconnect(); }
  });
});
