/**
 * amalit-server#9709 item 1 (follow-up of #9622, SECOND seat F3): the final write of the rate memory counts at shutdown has a
 * time budget. It writes what fits, and what does not is dropped on purpose and reported (`rate-limit-memory-stop-dropped`, numbers
 * only), so a large backlog on a slow database ends the step on time instead of being cut off by the drain's hard deadline.
 * The counter is driven with a fake store and fake timers: no database, no real wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldClass } from './config.js';
import { RateMemoryCounter, rateAlias, type PendingCount, type RateMemorySettings, type RateMemoryStore } from './memoryCounts.js';

const KEY = Buffer.from('1'.repeat(64), 'hex');
const keys = new Map([['k1', KEY]]);
const SETTINGS: RateMemorySettings = { intervalMs: 60_000, maxEntries: 1000, batchSize: 5 };
const policies = new Map<FieldClass, { mode: 'LOG_ONLY'; principalLimit: number; keyLimit: number; ipLimit: number }>(
  (['FAN_OUT_READS', 'WRITES', 'OTHER_READS'] as FieldClass[]).map(c => [c, { mode: 'LOG_ONLY', principalLimit: 1000, keyLimit: 1000, ipLimit: 1000 }]),
);

/** A store whose every write takes `ms` of (fake) time and records the batches it completed. */
function slowStore(ms: number, done: PendingCount[][] = []): RateMemoryStore {
  return {
    readPolicies: async () => ({ policies, clockOffsetMs: 0 }),
    write: async batch => { await new Promise(r => setTimeout(r, ms)); done.push([...batch]); },
  };
}
/** A counter that holds `n` counts of one unit each (one per principal), after one interval has read the policy. */
async function holding(n: number, store: RateMemoryStore): Promise<RateMemoryCounter> {
  const counter = new RateMemoryCounter(store, SETTINGS);
  await counter.tick();
  for (let i = 0; i < n; i += 1) counter.count('WRITES', { principal: `USER:p${i}`, internal: false }, 1n, false, keys);
  expect(counter.size).toBe(n);
  return counter;
}
const unitsOf = (batches: PendingCount[][]) => batches.flat().reduce((s, c) => s + c.units, 0n);
const stopAfter = async (counter: RateMemoryCounter, budgetMs: number | undefined, advanceMs: number) => {
  const p = counter.stop(budgetMs === undefined ? undefined : { budgetMs });
  await vi.advanceTimersByTimeAsync(advanceMs);
  return p;
};
let warn: ReturnType<typeof vi.spyOn>;
const stopLines = () => warn.mock.calls.filter(c => c[0] === 'rate-limit-memory-stop-dropped');

beforeEach(() => { vi.useFakeTimers(); warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('#9709 the stop write has a time budget', () => {
  it('a budget that is enough writes everything and reports nothing dropped', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(20, slowStore(10, done));
    const result = await stopAfter(counter, 10_000, 1000);
    expect(unitsOf(done)).toBe(20n);
    expect(result).toEqual({ written: 20, dropped: 0, droppedUnits: 0n });
    expect(stopLines()).toEqual([]);
  });

  it('no budget given: writes everything, as before this change', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(20, slowStore(10, done));
    await stopAfter(counter, undefined, 1000);
    expect(unitsOf(done)).toBe(20n);
    expect(stopLines()).toEqual([]);
  });

  it('a budget that runs out: the batches that fit are written, the rest is dropped and every count is accounted for', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(50, slowStore(40, done)); // ten batches of five, 40 ms each
    const result = await stopAfter(counter, 100, 1000);
    const written = unitsOf(done);
    expect(done.length).toBeGreaterThanOrEqual(2);
    expect(done.length).toBeLessThan(10);
    expect(result.written).toBe(done.flat().length);
    expect(BigInt(result.written) + result.droppedUnits).toBe(50n); // nothing is lost without being counted
    expect(result.dropped).toBe(50 - result.written);
    expect(written + result.droppedUnits).toBe(50n);
    expect(stopLines()).toHaveLength(1);
    expect(stopLines()[0]![1]).toMatchObject({ counts: String(result.dropped), units: String(result.droppedUnits), budgetMs: 100 });
  });

  it('a write that never answers does not hold the stop past its budget; its batch and the rest are reported', async () => {
    const store: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: () => new Promise<void>(() => undefined) };
    const counter = await holding(12, store);
    const t0 = Date.now();
    const result = await stopAfter(counter, 50, 60);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(result).toMatchObject({ written: 0, dropped: 12, droppedUnits: 12n });
    expect(stopLines()).toHaveLength(1);
  });

  it('a budget of zero writes nothing and reports all of it', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(7, slowStore(10, done));
    const result = await stopAfter(counter, 0, 100);
    expect(done).toEqual([]);
    expect(result).toEqual({ written: 0, dropped: 7, droppedUnits: 7n });
    expect(stopLines()).toHaveLength(1);
  });

  it('the line carries numbers only: no subject, alias or class', async () => {
    const counter = await holding(7, slowStore(10));
    await stopAfter(counter, 0, 100);
    expect(stopLines()).toHaveLength(1); // the line exists, so the checks below are not vacuous
    const text = JSON.stringify(stopLines());
    expect(text).not.toContain('USER:');
    expect(text).not.toContain(rateAlias('k1', KEY, 'WRITES', 'principal', 'USER:p0'));
    expect(text).not.toContain('WRITES');
  });

  it('a failed batch inside the budget is still an error, not a drop: its counts stay in memory and the stop throws as before', async () => {
    const store: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: async () => { throw Object.assign(new Error('x'), { code: 'P1001' }); } };
    const counter = await holding(6, store);
    const p = counter.stop({ budgetMs: 10_000 });
    const settled = expect(p).rejects.toMatchObject({ code: 'P1001' });
    await vi.advanceTimersByTimeAsync(10);
    await settled;
    expect(counter.size).toBe(6);
  });

  it('a running interval is waited for only within the budget', async () => {
    let release: () => void = () => undefined;
    const store: RateMemoryStore = {
      readPolicies: async () => ({ policies, clockOffsetMs: 0 }),
      write: () => new Promise<void>(resolve => { release = resolve; }),
    };
    const counter = await holding(3, store);
    void counter.tick().catch(() => undefined); // an interval that is mid-write when the stop comes
    await vi.advanceTimersByTimeAsync(1);
    const t0 = Date.now();
    const result = await stopAfter(counter, 50, 60);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(result.dropped).toBe(0); // its counts are in that write, not in memory
    expect(stopLines()).toHaveLength(1); // but the stop says it did not see the write finish
    expect(stopLines()[0]![1]).toMatchObject({ inFlight: true });
    release();
  });
});
