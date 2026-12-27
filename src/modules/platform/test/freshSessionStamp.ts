/** #8740, #9004: "this session was touched just now", judged on the DATABASE clock. */
import { expect } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';

/**
 * Expects the session's stored `updated_at` to be within 2 s of the database clock. For tests that fake only the app
 * clock, so `Date.now()` cannot measure it. `sessions.updated_at` is a `timestamp without time zone` holding UTC, hence
 * the `AT TIME ZONE 'UTC'`. The bound is on the ABSOLUTE age: a stamp from an app clock that runs ahead reads as a large
 * negative age.
 */
export async function expectFreshStamp(sessionId: string): Promise<void> {
  const [row] = await db.$queryRaw<Array<{ d: unknown }>>`SELECT EXTRACT(EPOCH FROM ((clock_timestamp() AT TIME ZONE 'UTC') - updated_at)) * 1000 AS d FROM sessions WHERE id = ${sessionId}`;
  expect(Math.abs(Number(row!.d))).toBeLessThan(2000);
}
