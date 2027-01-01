/**
 * #8006: `withinOneRateWindow` refuses a test whose Vitest budget cannot hold the helper's own worst-case sleep, so a caller that
 * forgets `RATE_WINDOW_TEST_TIMEOUT_MS` fails by name at the call and not as an intermittent timeout one run in twelve (#7979).
 * The check runs before any database read or sleep, so no case here waits for a window.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { FORCED_PHASE_HOOK_TIMEOUT_MS, RATE_WINDOW_MARGIN_MS, RATE_WINDOW_TEST_TIMEOUT_MS, assertRateWindowBudget, forcedPhaseHookTimeoutMs, withinOneRateWindow } from './rateWindow.js';

/** A client that fails the test if the helper reads it: the guard must refuse before touching the database. */
const untouchedDb = new Proxy({}, { get() { throw new Error('the guard did not refuse before reading the database'); } }) as unknown as PrismaClient;

describe('#8006 the budget guard of withinOneRateWindow', () => {
  it('1. refuses a 5000 ms budget by name, with the call, the budget and the required one; accepts RATE_WINDOW_TEST_TIMEOUT_MS', () => {
    expect(() => assertRateWindowBudget(5_000, RATE_WINDOW_MARGIN_MS)).toThrow(/withinOneRateWindow.*5000 ms.*10030 ms/);
    expect(() => assertRateWindowBudget(RATE_WINDOW_TEST_TIMEOUT_MS, RATE_WINDOW_MARGIN_MS)).not.toThrow();
    expect(() => assertRateWindowBudget(RATE_WINDOW_TEST_TIMEOUT_MS + 1, RATE_WINDOW_MARGIN_MS)).not.toThrow();
    expect(() => assertRateWindowBudget(RATE_WINDOW_TEST_TIMEOUT_MS - 1, RATE_WINDOW_MARGIN_MS)).toThrow(/10030 ms/);
    expect(RATE_WINDOW_TEST_TIMEOUT_MS).toBe(10_030);
  });

  it('2. a non-default margin raises the requirement: 20 000 ms of margin needs 25 030 ms', () => {
    expect(() => assertRateWindowBudget(RATE_WINDOW_TEST_TIMEOUT_MS, 20_000)).toThrow(/25030 ms/);
    expect(() => assertRateWindowBudget(25_030, 20_000)).not.toThrow();
  });

  it('3. no current test (a hook or a bare script) checks nothing', () => {
    expect(() => assertRateWindowBudget(undefined, RATE_WINDOW_MARGIN_MS)).not.toThrow();
    expect(() => assertRateWindowBudget(undefined, 20_000)).not.toThrow();
  });

  // A hook's budget is the hook timeout, not the test's, and Vitest reports the current test while a beforeEach or afterEach runs:
  // the guard must not hold a hook to the 5000 ms of the test it belongs to (authRateHardening4677 calls the helper from a beforeEach).
  describe('3b. a beforeEach or afterEach hook is not held to the test budget', () => {
    // Each hook outcome is recorded under its test's name and judged in afterAll, so no test depends on the one before it: any case
    // runs alone (`-t`) or shuffled (#8050; a case that read the previous test's afterEach failed alone).
    const REFUSED_NOTHING = /did not refuse before reading the database/;
    let beforeEachOutcome: unknown = 'not run';
    const afterEachOutcomes: Array<{ test: string; outcome: unknown }> = [];
    let testsRun = 0;
    beforeEach(async () => { testsRun += 1; beforeEachOutcome = await withinOneRateWindow(untouchedDb, 'FAN_OUT_READS').then(() => 'resolved', (e: Error) => e.message); });
    afterEach(async (ctx) => {
      const outcome = await withinOneRateWindow(untouchedDb, 'FAN_OUT_READS').then(() => 'resolved', (e: Error) => e.message);
      afterEachOutcomes.push({ test: ctx.task.name, outcome });
    });
    afterAll(() => {
      expect(afterEachOutcomes, 'one afterEach outcome for every test that ran').toHaveLength(testsRun);
      for (const { test, outcome } of afterEachOutcomes) expect(outcome, `the afterEach after "${test}"`).toMatch(REFUSED_NOTHING);
    });
    it('reaches the database read from a beforeEach (the test body keeps the default budget)', () => {
      expect(beforeEachOutcome).toMatch(REFUSED_NOTHING);
    });
    // A body under a beforeEach is held to the test budget (Vitest's default, 5000 ms, given here explicitly): a guard that skips the
    // check whenever `hooks.beforeEach` is set (truthy, not just 'run') would let this body through to the database read. Its own
    // afterEach is judged in afterAll above.
    it('a body at the default budget under a beforeEach still fails by name before any read', async () => {
      await expect(withinOneRateWindow(untouchedDb, 'FAN_OUT_READS')).rejects.toThrow(new RegExp(`withinOneRateWindow.*5000 ms.*${RATE_WINDOW_TEST_TIMEOUT_MS} ms`));
    }, 5_000);
  });

  describe('4. through the helper, at the budget the test really has', () => {
    it('a test at Vitest\'s default budget that calls the helper fails by name before any read', async () => {
      await expect(withinOneRateWindow(untouchedDb, 'FAN_OUT_READS')).rejects.toThrow(/withinOneRateWindow.*5000 ms.*10030 ms/);
    }, 5_000);
    it('a test at RATE_WINDOW_TEST_TIMEOUT_MS passes the guard (it reaches the database read)', async () => {
      await expect(withinOneRateWindow(untouchedDb, 'FAN_OUT_READS')).rejects.toThrow(/did not refuse before reading the database/);
    }, RATE_WINDOW_TEST_TIMEOUT_MS);
    it('the budget given as an option counts too', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, async () => {
      await expect(withinOneRateWindow(untouchedDb, 'FAN_OUT_READS')).rejects.toThrow(/did not refuse/);
    });
  });
  describe('4b. a describe-level timeout counts', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
    it('passes the guard', async () => {
      await expect(withinOneRateWindow(untouchedDb, 'FAN_OUT_READS')).rejects.toThrow(/did not refuse/);
    });
  });
});

describe('#9832 the hook budget of a forced phase follows the window it waits in', () => {
  it('2 windows and 10 s: 130 s for a 1 min window (the old fixed size), 1810 s for 15 min, 7210 s for 1 h', () => {
    expect(forcedPhaseHookTimeoutMs(60)).toBe(130_000);
    expect(FORCED_PHASE_HOOK_TIMEOUT_MS).toBe(forcedPhaseHookTimeoutMs(60));
    expect(forcedPhaseHookTimeoutMs(900)).toBe(1_810_000);
    expect(forcedPhaseHookTimeoutMs(3600)).toBe(7_210_000);
  });

  it('a longer window is not held to the 1 min size: that budget is shorter than the longest wait (one whole window)', () => {
    for (const windowSeconds of [900, 3600]) {
      expect(FORCED_PHASE_HOOK_TIMEOUT_MS, `${windowSeconds} s window`).toBeLessThan(windowSeconds * 1000);
      expect(forcedPhaseHookTimeoutMs(windowSeconds), `${windowSeconds} s window`).toBeGreaterThan(windowSeconds * 1000);
    }
  });
});
