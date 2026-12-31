/**
 * amalit-server#9585 item 1: `lockMembershipWriters` takes the caller's `users` row FOR SHARE and the named person's FOR KEY SHARE
 * in ID order, so no writer waits on a holder across the pair (the comment on the function). Dropping the `.sort()` kept every other
 * test green. This one runs the real locks with two connections: a holder (erasure's shape: `users` rows FOR UPDATE, one at a time)
 * has the LOWER id's row, a writer whose caller has the HIGHER id and names the lower one starts, and the holder then asks for the
 * higher row. In id order the writer waits on the lower row holding nothing, so the holder gets the higher row and finishes. Out of id
 * order (caller first) the writer holds the higher row FOR SHARE while it waits on the lower one, the holder waits on the writer,
 * and Postgres reports a deadlock (40P01) after `deadlock_timeout`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { lockMembershipWriters } from './channelMembers.js';

let low: string, high: string;

beforeEach(async () => {
  await cleanDb(db);
  const tag = `l9585${Math.floor(Math.random() * 1e6)}`;
  const made = await Promise.all([0, 1].map((n) => db.user.create({ data: { handle: `${tag}-${n}`, email: `${tag}-${n}@example.test`, roles: ['READER'] } })));
  [low, high] = made.map((u) => u.id).sort() as [string, string];
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until some backend is blocked on a lock behind a `users` row statement (the writer is waiting on the holder). */
async function writerIsWaiting(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const waiting = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM users%FOR%SHARE%'`;
    if (waiting[0] && waiting[0].n > 0n) return;
    await sleep(50);
  }
  throw new Error('the writer never waited on the holder');
}

describe('#9585 lockMembershipWriters locks in id order', () => {
  it('a writer whose caller has the higher id and names the lower one waits for the holder without holding the higher row', async () => {
    let writerDone = false;
    await db.$transaction(async (holder) => {
      await holder.$queryRaw`SELECT id FROM users WHERE id = ${low} FOR UPDATE`;
      void db.$transaction((tx) => lockMembershipWriters(tx, high, low), { timeout: 30_000 }).then(() => { writerDone = true; });
      await writerIsWaiting();
      // Erasure's next row. In id order the writer holds nothing, so this is granted at once; out of order it deadlocks.
      await holder.$queryRaw`SELECT id FROM users WHERE id = ${high} FOR UPDATE`;
      expect(writerDone).toBe(false); // the writer is still behind the holder's lock on the lower row
    }, { timeout: 30_000 });
    // The holder committed: the writer takes both rows and finishes.
    for (let i = 0; i < 100 && !writerDone; i++) await sleep(50);
    expect(writerDone).toBe(true);
  }, 60_000);

  it('the other order (caller has the lower id) is the same sequence either way and also completes', async () => {
    let writerDone = false;
    await db.$transaction(async (holder) => {
      await holder.$queryRaw`SELECT id FROM users WHERE id = ${low} FOR UPDATE`;
      void db.$transaction((tx) => lockMembershipWriters(tx, low, high), { timeout: 30_000 }).then(() => { writerDone = true; });
      await writerIsWaiting();
      await holder.$queryRaw`SELECT id FROM users WHERE id = ${high} FOR UPDATE`;
    }, { timeout: 30_000 });
    for (let i = 0; i < 100 && !writerDone; i++) await sleep(50);
    expect(writerDone).toBe(true);
  }, 60_000);
});
