import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { expectFreshStamp } from './freshSessionStamp.js';

// #9049: `expectFreshStamp` bounds the ABSOLUTE age of a session's `updated_at` against the database clock, so a stamp
// from an app clock that runs ahead (a negative age) fails. Without this pin, removing the `Math.abs` left every
// 30 h-ahead case in the callers green.

beforeEach(() => cleanDb(db));

/** A session whose `updated_at` is `offset` from the DATABASE clock (`updated_at` is a UTC `timestamp without time zone`). */
async function sessionStampedAt(offset: string): Promise<string> {
  const id = generateId();
  await db.session.create({ data: { id, tool: 'vitest' } });
  await db.$executeRawUnsafe(`UPDATE sessions SET updated_at = (clock_timestamp() AT TIME ZONE 'UTC') + interval '${offset}' WHERE id = $1`, id);
  return id;
}

describe('expectFreshStamp (#9049)', () => {
  it('accepts a stamp taken just now on the database clock', async () => {
    await expectFreshStamp(await sessionStampedAt('0 seconds'));
  });

  it('rejects a stamp 30 hours ahead of the database clock (a negative age)', async () => {
    await expect(expectFreshStamp(await sessionStampedAt('30 hours'))).rejects.toThrow();
  });

  it('rejects a stamp 30 hours behind the database clock', async () => {
    await expect(expectFreshStamp(await sessionStampedAt('-30 hours'))).rejects.toThrow();
  });
});
