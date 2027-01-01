/**
 * #7013: pin the wall clock to 12:00 UTC of today for every test of the calling file, so a run that straddles 00:00 UTC
 * cannot roll a UTC-day bucket between a test's seed and its read.
 *
 * Daily quota counters (`quota_counters`, `window: 'day'`, `resetAt` = the next UTC midnight; cor:acl:050:04) and the
 * wake budget (`app_wake_days`, one row per UTC day; cor:agt:080:15) are keyed to the UTC day of the clock the code reads.
 * A test that fills such a bucket and reads it back passes inside one UTC day; if midnight falls between the two the read
 * lands in a fresh bucket (an exhausted quota is not, a wake count is 0 or split over two rows).
 *
 * Only `Date` is faked, and it keeps advancing with real time (`shouldAdvanceTime`), so timers, waits and elapsed-time
 * checks behave as before; the file gets twelve hours of margin either side of the pinned instant.
 * Call once at the top level of the test file (or inside a `describe`): it registers its own hooks.
 */
import { afterEach, beforeEach, vi } from 'vitest';

/** Today's 12:00:00.000 UTC, by the real clock. */
export function utcMiddayToday(): Date {
  const d = new Date();
  d.setUTCHours(12, 0, 0, 0);
  return d;
}

export function pinClockToUtcMidday(): void {
  beforeEach(() => {
    const midday = utcMiddayToday();
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, now: midday });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}
