/** #6321: the hourly sweep of the personal-data access record: its switch, its interval and what a failure logs. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { piiAccessSweepDisabledReason, startPiiAccessSweepLoop } from './piiAccessSweep.js';

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('piiAccessSweepDisabledReason', () => {
  it('is null when enabled and names the reason otherwise', () => {
    expect(piiAccessSweepDisabledReason({ NODE_ENV: 'production' })).toBeNull();
    expect(piiAccessSweepDisabledReason({ NODE_ENV: 'production', DISABLE_PII_ACCESS_SWEEP: 'false' })).toBeNull();
    expect(piiAccessSweepDisabledReason({ NODE_ENV: 'production', DISABLE_PII_ACCESS_SWEEP: 'true' })).toBe('DISABLE_PII_ACCESS_SWEEP');
    expect(piiAccessSweepDisabledReason({ NODE_ENV: 'test' })).toBe('NODE_ENV=test');
  });
});

describe('the loop', () => {
  it('runs after the initial delay, then hourly, survives a failure and logs only its code', async () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const purge = vi.fn().mockRejectedValueOnce(Object.assign(new Error('CANARY'), { code: 'P2010' })).mockResolvedValue(0);
    const loop = startPiiAccessSweepLoop({} as never, { purge });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(purge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(err.mock.calls)).toContain('P2010');
    expect(JSON.stringify(err.mock.calls)).not.toContain('CANARY');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(purge).toHaveBeenCalledTimes(2);
    loop.stop();
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(purge).toHaveBeenCalledTimes(2);
  });

  it('never overlaps itself', async () => {
    vi.useFakeTimers();
    const purge = vi.fn(() => new Promise<number>(() => undefined));
    startPiiAccessSweepLoop({} as never, { purge });
    await vi.advanceTimersByTimeAsync(4 * 3_600_000);
    expect(purge).toHaveBeenCalledTimes(1);
  });
});
