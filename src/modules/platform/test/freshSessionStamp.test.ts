/**
 * Self-test of `expectFreshStamp` (#9049, left from the BLIND read of #9025): the helper bounds the ABSOLUTE age of a
 * session's `updated_at` against the database clock, so a stamp from an app clock running ahead (a negative age) must be
 * rejected. Without `Math.abs` a stamp 30 h ahead reads as a large negative age and passes; nothing else pins that.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { expectFreshStamp } from './freshSessionStamp.js';

beforeEach(() => cleanDb(db));

/** A bare session whose `updated_at` is set from the DATABASE clock, `offsetHours` from now (UTC, the column's zone). */
async function sessionStamped(offsetHours: number): Promise<string> {
  const id = generateId();
  await db.session.create({ data: { id, type: 'DEVELOPER', startedAt: new Date() } });
  await db.$executeRaw`UPDATE sessions SET updated_at = (clock_timestamp() AT TIME ZONE 'UTC') + ${offsetHours}::int * interval '1 hour' WHERE id = ${id}`;
  return id;
}

describe('expectFreshStamp (#9049)', () => {
  it('accepts a stamp written just now on the database clock', async () => {
    await expectFreshStamp(await sessionStamped(0));
  });

  it('rejects a stamp 30 h AHEAD of the database clock (a negative age is out of bound too)', async () => {
    await expect(expectFreshStamp(await sessionStamped(30))).rejects.toThrow();
  });

  it('rejects a stamp 30 h BEHIND the database clock', async () => {
    await expect(expectFreshStamp(await sessionStamped(-30))).rejects.toThrow();
  });
});
