/**
 * amalit-server#9709 item 1 (follow-up of #9622, SECOND seat F3): the final write of the rate memory counts at shutdown has a
 * time budget. It writes what fits, and what does not is dropped on purpose and reported (`rate-limit-memory-stop-dropped`, numbers
 * only), so a large backlog on a slow database ends the step on time instead of being cut off by the drain's hard deadline.
 * The counter is driven with a fake store and fake timers: no database, no real wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { FieldClass } from './config.js';
import { RateMemoryCounter, rateAlias, within, type PendingCount, type RateMemorySettings, type RateMemoryStore } from './memoryCounts.js';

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
/** Units of count `i`: one to three, so a count of entries and a sum of units differ. */
const weight = (i: number) => BigInt((i % 3) + 1);
const totalUnits = (n: number) => Array.from({ length: n }, (_, i) => weight(i)).reduce((a, b) => a + b, 0n);
/** A counter that holds `n` counts (one per principal, `weight(i)` units each), after one interval has read the policy. */
async function holding(n: number, store: RateMemoryStore): Promise<RateMemoryCounter> {
  const counter = new RateMemoryCounter(store, SETTINGS);
  await counter.tick();
  for (let i = 0; i < n; i += 1) counter.count('WRITES', { principal: `USER:p${i}`, internal: false }, weight(i), false, keys);
  expect(counter.size).toBe(n);
  return counter;
}
const unitsOf = (batches: PendingCount[][]) => batches.flat().reduce((s, c) => s + c.units, 0n);
const stopAfter = async (counter: RateMemoryCounter, budgetMs: number | undefined, advanceMs: number) => {
  const p = counter.stop(budgetMs === undefined ? undefined : { budgetMs });
  p.catch(() => undefined); // a stop that fails while the clock advances is handled by the caller after it, not unhandled meanwhile
  await vi.advanceTimersByTimeAsync(advanceMs);
  return p;
};
let warn: MockInstance<typeof console.warn>;
const stopLines = () => warn.mock.calls.filter(c => c[0] === 'rate-limit-memory-stop-dropped');

beforeEach(() => { vi.useFakeTimers(); warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('#9709 the stop write has a time budget', () => {
  it('a budget that is enough writes everything and reports nothing dropped', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(20, slowStore(10, done));
    const result = await stopAfter(counter, 10_000, 1000);
    expect(unitsOf(done)).toBe(totalUnits(20));
    expect(result).toEqual({ written: 20, dropped: 0, droppedUnits: 0n });
    expect(stopLines()).toEqual([]);
  });

  it('no budget given: writes everything, as before this change', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(20, slowStore(10, done));
    await stopAfter(counter, undefined, 1000);
    expect(unitsOf(done)).toBe(totalUnits(20));
    expect(stopLines()).toEqual([]);
  });

  it('a budget that runs out: the batches that fit are written, the rest is dropped and every count is accounted for', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(50, slowStore(40, done)); // ten batches of five, 40 ms each
    const result = await stopAfter(counter, 100, 100); // the third batch is still writing when the budget ends
    const written = unitsOf(done);
    expect(done.length).toBeGreaterThanOrEqual(2);
    expect(done.length).toBeLessThan(10);
    expect(result.written).toBe(done.flat().length);
    expect(result.dropped).toBe(50 - result.written);
    expect(written + result.droppedUnits).toBe(totalUnits(50)); // nothing is lost without being counted, in units and not only in entries
    expect(result.droppedUnits).not.toBe(BigInt(result.dropped)); // the weights differ, so units are not entries
    expect(stopLines()).toHaveLength(1);
    expect(stopLines()[0]![1]).toMatchObject({ counts: String(result.dropped), units: String(result.droppedUnits), budgetMs: 100 });
  });

  it('a write that never answers does not hold the stop past its budget; its batch and the rest are reported', async () => {
    const store: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: () => new Promise<void>(() => undefined) };
    const counter = await holding(12, store);
    const t0 = Date.now();
    const result = await stopAfter(counter, 50, 60);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(result).toMatchObject({ written: 0, dropped: 12, droppedUnits: totalUnits(12) });
    expect(stopLines()).toHaveLength(1);
    expect(stopLines()[0]![1]).toMatchObject({ inFlight: true, failed: false }); // a write was still running when the budget ended
  });

  it('a budget of zero writes nothing and reports all of it', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(7, slowStore(10, done));
    const result = await stopAfter(counter, 0, 100);
    expect(done).toEqual([]);
    expect(result).toEqual({ written: 0, dropped: 7, droppedUnits: totalUnits(7) });
    expect(stopLines()[0]![1]).toMatchObject({ counts: '7', units: String(totalUnits(7)) });
    expect(stopLines()).toHaveLength(1);
  });

  it('the line carries numbers only: no subject, alias or class', async () => {
    const counter = await holding(7, slowStore(10));
    await stopAfter(counter, 0, 100);
    expect(stopLines()).toHaveLength(1); // the line exists, so the checks below are not vacuous
    expect(Object.keys(stopLines()[0]![1] as object)).toEqual(['counts', 'units', 'budgetMs', 'inFlight', 'failed']); // the line's shape: nothing else can ride on it (SECURITY P3-1)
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
    // QA F1 / BLIND F4: the counts that failed inside the budget are lost with the process, and the line says so (numbers only)
    expect(stopLines()).toHaveLength(1);
    expect(stopLines()[0]![1]).toMatchObject({ counts: '6', units: String(totalUnits(6)), failed: true, budgetMs: 10_000 });
  });

  it('with no budget a failed batch throws and keeps every count, and a running interval is waited for (LOCAL P2-2)', async () => {
    const failing: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: async () => { throw Object.assign(new Error('x'), { code: 'P1001' }); } };
    const counter = await holding(6, failing);
    const failure = expect(counter.stop()).rejects.toMatchObject({ code: 'P1001' });
    await vi.advanceTimersByTimeAsync(10);
    await failure;
    expect(counter.size).toBe(6);
    let release: () => void = () => undefined;
    const slow: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: () => new Promise<void>(r => { release = r; }) };
    const second = await holding(3, slow);
    void second.tick().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1);
    let stopped = false;
    const p = second.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).toBe(false); // no budget: it waits for the running interval, however long
    release();
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(stopped).toBe(true);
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

  it('a synchronous throw from the store is a failed batch like any other: its counts go back to memory (BLIND P3)', async () => {
    const store: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: () => { throw new Error('sync'); } };
    const counter = await holding(6, store);
    await expect(counter.stop({ budgetMs: 10_000 })).rejects.toThrow('sync');
    expect(counter.size).toBe(6);
  });

  it('a batch that never started (budget 0) is dropped, not reported as still running (BLIND P3)', async () => {
    const done: PendingCount[][] = [];
    const counter = await holding(5, slowStore(0, done)); // one batch, zero ms
    const result = await stopAfter(counter, 0, 10);
    expect(result.dropped).toBe(5); // budget 0: not started, nothing written
    expect(stopLines()[0]![1]).toMatchObject({ inFlight: false });
  });

  it('a write that finished just as the budget ran out is written, not dropped: the stop calls within with the write the way it is (#9750 item 3)', async () => {
    const done: PendingCount[][] = [];
    // The write ends at once but the clock is past the budget when the stop looks: no time is left, yet the write is done.
    const store: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: async batch => { vi.setSystemTime(Date.now() + 500); done.push([...batch]); } };
    const counter = await holding(5, store);
    const result = await stopAfter(counter, 100, 10);
    expect(result).toEqual({ written: 5, dropped: 0, droppedUnits: 0n });
    expect(stopLines()).toEqual([]);
  });

  it('a write that failed just as the budget ran out is a failure, not a drop (#9750 item 3)', async () => {
    const store: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: async () => { vi.setSystemTime(Date.now() + 500); throw Object.assign(new Error('x'), { code: 'P1001' }); } };
    const counter = await holding(5, store);
    const failure = expect(stopAfter(counter, 100, 10)).rejects.toMatchObject({ code: 'P1001' });
    await failure;
    expect(counter.size).toBe(5);
    expect(stopLines()[0]![1]).toMatchObject({ failed: true, inFlight: false });
  });

  it('each write is given the time left as its own timeout, so it cannot outlive the budget', async () => {
    const seen: Array<number | undefined> = [];
    const store: RateMemoryStore = { readPolicies: async () => ({ policies, clockOffsetMs: 0 }), write: async (_b, _p, o) => { seen.push(o?.timeoutMs); await new Promise(r => setTimeout(r, 40)); } };
    const counter = await holding(15, store); // three batches
    await stopAfter(counter, 1000, 200);
    expect(seen).toHaveLength(3);
    expect(seen[0]!).toBeLessThanOrEqual(1000);
    expect(seen[0]!).toBeGreaterThan(900);
    expect(seen[2]!).toBeLessThan(seen[0]!);
  });

  it('within: a promise that had already settled is true even with no time left; one that has not is false (BLIND P3)', async () => {
    expect(await within(Promise.resolve(true), 0)).toBe(true);
    expect(await within(Promise.resolve(true), -5)).toBe(true);
    expect(await within(new Promise<boolean>(() => undefined), 0)).toBe(false);
    await expect(within(Promise.reject(new Error('x')), 0)).rejects.toThrow('x'); // a write that failed is a failure for the caller's catch, not a drop (#9750)
    expect(await within(new Promise<void>(r => setTimeout(r, 50)).then(() => 'late'), 0)).toBe(false);
  });
});
