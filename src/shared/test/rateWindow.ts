import { TestRunner } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/index.js';

/** #3074. Default safety margin: a sequence of admissions that starts with at least this long left in the window fits in it. */
export const RATE_WINDOW_MARGIN_MS = 5_000;
/** Past the boundary, so the next window has certainly begun on the database clock. */
const PAST_BOUNDARY_MS = 30;
/**
 * #3480. The longest `withinOneRateWindow` can sleep at the default margin, for ANY window
 * length: `rateWindowWaitMs` sleeps only when less than the margin remains, and then for that
 * remainder plus `PAST_BOUNDARY_MS`. Pinned across the 1 min, 15 min and 1 h windows in
 * rateWindow3074.test.ts.
 */
export const RATE_WINDOW_MAX_SLEEP_MS = RATE_WINDOW_MARGIN_MS + PAST_BOUNDARY_MS;
/** Vitest's default per-test budget, which the body keeps after the sleep. */
const VITEST_DEFAULT_TIMEOUT_MS = 5_000;
/**
 * #3480. The Vitest budget for every test that calls `withinOneRateWindow` at the default
 * margin. A test that keeps Vitest's default 5000 ms budget can spend all of it asleep, so
 * the budget is the worst-case sleep plus that same default for the body.
 */
export const RATE_WINDOW_TEST_TIMEOUT_MS = RATE_WINDOW_MAX_SLEEP_MS + VITEST_DEFAULT_TIMEOUT_MS;
/**
 * #3480, #9832. Hook budget for `untilRateWindowRemaining` on a window of `windowSeconds`: it can wait almost a whole window plus a
 * clock read, so 2 windows and 10 s leave ample scheduling slack. Derived from the window, so a 15 min window is not given a 1 min budget.
 */
export const forcedPhaseHookTimeoutMs = (windowSeconds: number): number => 2 * windowSeconds * 1000 + 10_000;
/** The hook budget on a 1 min window (what a class with the default 60 s window needs). */
export const FORCED_PHASE_HOOK_TIMEOUT_MS = forcedPhaseHookTimeoutMs(60);

/**
 * #9832. Throws, naming the window, the budget and the required one, when a hook registered with `hookBudgetMs` cannot hold the wait
 * of `untilRateWindowRemaining` on a window of `windowSeconds`: a policy row with a longer window then fails by name and not as a
 * hook timeout. The hook budget is fixed when the hook is registered, so the registration derives it from the class's default window
 * and the hook checks the window the database holds.
 */
export function assertForcedPhaseHookBudget(hookBudgetMs: number, windowSeconds: number): void {
  const required = forcedPhaseHookTimeoutMs(windowSeconds);
  if (hookBudgetMs < required) {
    throw new Error(`forced phase needs a hook budget of ${required} ms for a ${windowSeconds} s window; this hook has ${hookBudgetMs} ms. Register it with forcedPhaseHookTimeoutMs(<the window>)`);
  }
}

/**
 * #9832. Throws when `untilRateWindowRemaining` did not leave the lead it was asked for: `remainingMs` must lie in (0, leadMs + slackMs].
 * Past the boundary the clock reads almost a whole window, so a run that lost its lead (a hook-to-guard gap that outlasted it) fails
 * here with that reason and not by passing without crossing the boundary.
 */
export function assertBoundaryLeadReached(remainingMs: number, leadMs: number, slackMs: number): void {
  if (!(remainingMs > 0 && remainingMs <= leadMs + slackMs)) {
    throw new Error(`boundary lead lost: ${remainingMs} ms left in the window, need (0, ${leadMs + slackMs}] (lead ${leadMs} ms, slack ${slackMs} ms)`);
  }
}
/** #3480 forced-phase pins: time left in the window when the pinned site starts (inside the helper's sleep zone). */
export const FORCED_REMAINING_MS = RATE_WINDOW_MARGIN_MS - 10;

/**
 * Pure rule: how long to sleep so that `marginMs` remains in the fixed window
 * the database clock is in. 0 when enough of the window is left.
 */
export function rateWindowWaitMs(nowMs: number, windowSeconds: number, marginMs = RATE_WINDOW_MARGIN_MS): number {
  const windowMs = windowSeconds * 1000;
  const remaining = windowMs - (nowMs % windowMs);
  return remaining < marginMs ? remaining + PAST_BOUNDARY_MS : 0;
}

/**
 * #8006. The Vitest budget a call of `withinOneRateWindow` needs at `marginMs`: its worst-case sleep (the margin, then the
 * boundary slack) plus Vitest's default for the body. At the default margin this is `RATE_WINDOW_TEST_TIMEOUT_MS`.
 */
const requiredRateWindowBudgetMs = (marginMs: number): number => marginMs + PAST_BOUNDARY_MS + VITEST_DEFAULT_TIMEOUT_MS;

/**
 * #8006. The budget of the test whose BODY is running, `undefined` otherwise. Vitest reports the current test also while its
 * beforeEach or afterEach runs, but a hook is held to the hook timeout and not to the test's, so a hook is not checked.
 */
function currentTestBudgetMs(): number | undefined {
  const test = TestRunner.getCurrentTest();
  const hooks = test?.result?.hooks;
  if (hooks?.beforeEach === 'run' || hooks?.afterEach === 'run') return undefined;
  return test?.timeout;
}

/**
 * #8006. Throws, naming the call, the budget and the required one, when the current test's budget cannot hold the worst-case
 * sleep of `withinOneRateWindow` at `marginMs`; a caller that forgot `RATE_WINDOW_TEST_TIMEOUT_MS` then fails at the call and not
 * as a timeout one run in twelve (#7979). `timeoutMs` is the resolved budget of the current test (an option, a trailing number, a
 * describe-level timeout or `--testTimeout` all count), `undefined` outside a test (a hook, a script), where nothing is checked.
 */
export function assertRateWindowBudget(timeoutMs: number | undefined, marginMs: number): void {
  if (timeoutMs === undefined) return;
  const required = requiredRateWindowBudgetMs(marginMs);
  if (timeoutMs < required) {
    throw new Error(`withinOneRateWindow needs a test budget of ${required} ms at a ${marginMs} ms margin (its longest sleep, then ${VITEST_DEFAULT_TIMEOUT_MS} ms for the body); this test has ${timeoutMs} ms. Give it RATE_WINDOW_TEST_TIMEOUT_MS (or a budget of ${required} ms) as its timeout.`);
  }
}

/**
 * Waits (on the DATABASE clock, the one `admitRateInTx` reads after the subject locks)
 * until the current fixed window of `fieldClass` has at least `marginMs` left, so a
 * multi-admission test sequence lands in ONE window. The window length is read from the
 * class's policy row (windows differ per class: 15 min, 1 h, 1 min), never hard-coded.
 *
 * Limit: the margin is not a guarantee. A scheduling stall longer than the margin
 * between this call and the last admission can still cross the boundary.
 */
export async function withinOneRateWindow(db: PrismaClient, fieldClass: string, marginMs = RATE_WINDOW_MARGIN_MS): Promise<void> {
  assertRateWindowBudget(currentTestBudgetMs(), marginMs); // before any read or sleep (#8006)
  const { windowSeconds } = await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass }, select: { windowSeconds: true } });
  const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const wait = rateWindowWaitMs(now.getTime(), windowSeconds, marginMs);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

/**
 * #3099. Pure rule: how long to sleep so that `msBefore` remains before a window boundary.
 * When at least `msBefore` remains, that is the current boundary; when less remains (a late
 * start), the lead cannot be met in this window, so it targets the FOLLOWING boundary.
 */
export function rateBoundaryLeadWaitMs(nowMs: number, windowSeconds: number, msBefore: number): number {
  const windowMs = windowSeconds * 1000;
  const remaining = windowMs - (nowMs % windowMs);
  return remaining >= msBefore ? remaining - msBefore : remaining + windowMs - msBefore;
}

/**
 * Sleeps on the database clock until it is at most `msBefore` before a window boundary
 * (test-only boundary forcing). A late start waits into the next window (#3099), and the
 * database clock is rechecked after each sleep, so an early timer wake or a sleep that ran
 * across a boundary is corrected rather than returned from.
 */
export async function untilBeforeRateBoundary(db: PrismaClient, windowSeconds: number, msBefore: number): Promise<void> {
  const windowMs = windowSeconds * 1000;
  if (!(msBefore > 0 && msBefore < windowMs)) throw new Error(`msBefore ${msBefore} must lie inside a ${windowMs} ms window`);
  const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const first = rateBoundaryLeadWaitMs(now.getTime(), windowSeconds, msBefore);
  if (first > 0) await new Promise(r => setTimeout(r, first));
  for (let i = 0; i < 3; i++) {
    const remaining = await dbRemainingMs(db, windowMs);
    if (remaining <= msBefore) return;
    await new Promise(r => setTimeout(r, remaining - msBefore));
  }
  throw new Error(`untilBeforeRateBoundary: lead ${msBefore} ms not reached`);
}

/** Time left in the current fixed window on the database clock. */
async function dbRemainingMs(db: PrismaClient, windowMs: number): Promise<number> {
  const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return windowMs - (now.getTime() % windowMs);
}

/**
 * #3480. Sleeps on the database clock until EXACTLY `msBefore` (within scheduling slack)
 * remains in the current window, then re-reads the clock and returns what actually remains.
 * Unlike `untilBeforeRateBoundary` (which returns at once when less than `msBefore` is left,
 * so its caller may already be past the point it asked for), this one waits into the next
 * window first, so the caller always lands at the requested phase.
 */
export async function untilRateWindowRemaining(db: PrismaClient, windowSeconds: number, msBefore: number): Promise<number> {
  const windowMs = windowSeconds * 1000;
  if (!(msBefore > 0 && msBefore < windowMs)) throw new Error(`msBefore ${msBefore} must lie inside a ${windowMs} ms window`);
  const remaining = await dbRemainingMs(db, windowMs);
  const wait = remaining > msBefore ? remaining - msBefore : remaining + windowMs - msBefore;
  await new Promise(r => setTimeout(r, wait));
  return dbRemainingMs(db, windowMs);
}

/**
 * #3480 forced-phase pins: force the phase, then assert the helper's sleep zone was really
 * reached, so a skewed clock or a wrong window fails loudly instead of pinning nothing.
 */
export async function forceRateWindowSleepZone(db: PrismaClient, windowSeconds: number): Promise<void> {
  const remaining = await untilRateWindowRemaining(db, windowSeconds, FORCED_REMAINING_MS);
  if (!(remaining > 0 && remaining < RATE_WINDOW_MARGIN_MS)) {
    throw new Error(`forced phase missed: ${remaining} ms left, need (0, ${RATE_WINDOW_MARGIN_MS})`);
  }
}

/** #6605 boundary pins: how long after an admission a pinned sequence waits, so it straddles an unguarded boundary. */
export const RATE_BOUNDARY_CROSS_MS = 1_750;
/** #6605: how long before the boundary the shifted clock starts. */
const SHIFTED_LEAD_MS = 1_500;

/**
 * #6605 boundary pins: a view of `db` whose limiter clock read (`clock_timestamp()`, also inside its
 * transactions) is the database clock shifted so that it now stands 1.5 s before a `windowSeconds`
 * boundary, and then runs on in real time. Pins any policy window (15 min included) without changing
 * the policy or sleeping for it. Give the view to BOTH `withinOneRateWindow` and the code under test:
 * a multi-admission sequence on it straddles the boundary unless the guard crosses it first.
 */
export async function atRateBoundary(db: PrismaClient, windowSeconds: number): Promise<{ db: PrismaClient; boundary: number }> {
  const windowMs = windowSeconds * 1000;
  const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const boundary = (Math.floor((now.getTime() + SHIFTED_LEAD_MS) / windowMs) + 1) * windowMs;
  const offset = boundary - SHIFTED_LEAD_MS - now.getTime();
  const view = <T extends object>(target: T): T => new Proxy(target, {
    get(t, key) {
      const value = Reflect.get(t, key) as unknown;
      if (key === '$transaction') {
        return (run: unknown, options?: unknown) => (value as (r: unknown, o?: unknown) => unknown).call(
          t, typeof run === 'function' ? (tx: object) => (run as (x: object) => unknown)(view(tx)) : run, options);
      }
      if (key === '$queryRaw') {
        return async (sql: TemplateStringsArray, ...values: unknown[]) => {
          const rows = await (value as (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>).call(t, sql, ...values);
          if (!Array.isArray(sql) || !sql[0]?.includes("clock_timestamp() AT TIME ZONE 'UTC' AS now")) return rows;
          return [{ now: new Date((rows as Array<{ now: Date }>)[0]!.now.getTime() + offset) }];
        };
      }
      return value;
    },
  });
  return { db: view(db), boundary };
}
