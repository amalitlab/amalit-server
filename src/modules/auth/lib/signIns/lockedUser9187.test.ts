/**
 * amalit-server#9187 (follow-ups from #9174, #9145): pin `lockedUser` in `signInLinks.ts`, the connection side.
 *
 * 1. Order: the account's authority anchor first, then the user row. A transaction holds the user row; `finishConnect`
 *    must be seen waiting on that row while it already holds the advisory anchor (the merge-side pin is in
 *    `finishConnectMerge9145.test.ts`). With the two lines swapped it waits on the row holding no anchor.
 * 2. `FOR UPDATE`, not a weaker lock: while `finishConnect` holds the row (parked on its leg row, which it locks after
 *    `lockedUser`), a `FOR KEY SHARE NOWAIT` read of the user row is refused. `FOR KEY SHARE` conflicts only with
 *    `FOR UPDATE`, so the probe is granted under `FOR NO KEY UPDATE`, `FOR SHARE` and `FOR KEY SHARE` alike (a `FOR SHARE`
 *    probe could not tell `FOR UPDATE` from `FOR NO KEY UPDATE`: #9313).
 *
 * Test-only: no source changes.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { authorityAnchorDomain } from '../auth/authorityAnchors.js';
import { confirmFreshSignIn, recordIdpSignIn } from '../passkeys/freshSignIn.js';
import { beginConnect, finishConnect, recordConnectCallback } from './signInLinks.js';

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const BROWSER = h('browser');
type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

const user = async (data: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { handle: `u-${randomBytes(6).toString('hex')}`, roles: [], ...data } })).id;

/** A Google connection started and called back on an Apple account, so only its confirmation is left. */
async function connectionAwaitingConfirm(userId: string) {
  const { legId } = await recordIdpSignIn(db, { userId, method: 'apple', browserNonceHash: BROWSER, requestedFor: 'connect:google' });
  expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER, channel: 'idp' })).toBe(true);
  const legBrowserNonceHash = h(`leg-${randomBytes(8).toString('hex')}`);
  expect(await beginConnect(db, { userId, provider: 'google', browserNonceHash: BROWSER, legBrowserNonceHash })).toEqual({ ok: true });
  const back = await recordConnectCallback(db, { legBrowserNonceHash, provider: 'google', subject: 'g-NEW' });
  if (typeof back === 'string') throw new Error(`callback ${back}`);
  return () => finishConnect(db, { legSecret: back.legSecret, legBrowserNonceHash, provider: 'google' });
}

/** Hold a transaction open after `body` ran, until `release()`. */
function hold(body: (tx: Tx) => Promise<unknown>) {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let ready!: () => void;
  const isReady = new Promise<void>((r) => { ready = r; });
  const done = db.$transaction(async (tx) => { await body(tx); ready(); await released; }, { timeout: 30_000, maxWait: 10_000 });
  return { isReady, release, done };
}

/**
 * The backends of this database waiting on a lock, each with whether it holds THIS account's authority anchor (the advisory
 * lock `pg_advisory_xact_lock(hashtext(authorityAnchorDomain('user')), hashtext(id))`, a two-integer key: classid, objid, held
 * EXCLUSIVE: a shared anchor does not count):
 * polled, no sleep. An advisory lock of another kind or account does not count (#9313).
 */
async function waiters(userId: string, ms = 5_000): Promise<Array<{ pid: number; holdsAnchor: boolean }>> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const rows = await db.$queryRaw<Array<{ pid: number; holds_anchor: boolean }>>`
      SELECT DISTINCT w.pid, EXISTS (
          SELECT 1 FROM pg_locks a
           WHERE a.pid = w.pid AND a.granted AND a.locktype = 'advisory' AND a.mode = 'ExclusiveLock' AND a.objsubid = 2
             AND a.classid = hashtext(${authorityAnchorDomain('user')})::oid AND a.objid = hashtext(${userId})::oid) AS holds_anchor
        FROM pg_locks w JOIN pg_stat_activity s ON s.pid = w.pid
       WHERE NOT w.granted AND s.datname = current_database() AND w.pid <> pg_backend_pid()`;
    if (rows.length) return rows.map((r) => ({ pid: r.pid, holdsAnchor: r.holds_anchor }));
    await new Promise((r) => setTimeout(r, 25));
  }
  return [];
}

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'g');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g');
  vi.stubEnv('APPLE_CLIENT_ID', 'a');
  vi.stubEnv('APPLE_TEAM_ID', 'a');
  vi.stubEnv('APPLE_KEY_ID', 'a');
  vi.stubEnv('APPLE_PRIVATE_KEY', 'a');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('#9187 lockedUser on the connection side', () => {
  it('takes the account anchor before the user row: finishConnect waits on a held row while it holds the anchor', async () => {
    const id = await user({ appleId: 'a-1' });
    const finish = await connectionAwaitingConfirm(id);
    const row = hold(async (tx) => { await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`; });
    await row.isReady;
    const result = finish();
    const seen = await waiters(id);
    row.release();
    await row.done;
    expect(await result).toEqual({ ok: true });
    // One waiter, finishConnect, on the user row, already holding this account's anchor.
    expect(seen).toHaveLength(1);
    expect(seen[0].holdsAnchor).toBe(true);
  }, 30_000);

  it('locks the user row FOR UPDATE: a FOR KEY SHARE reader cannot get it while finishConnect holds it', async () => {
    const id = await user({ appleId: 'a-1' });
    const finish = await connectionAwaitingConfirm(id);
    // Park finishConnect after lockedUser: its next statement locks the leg row, which this transaction holds.
    const leg = hold(async (tx) => { await tx.$queryRaw`SELECT id FROM provider_link_legs WHERE user_id = ${id} FOR UPDATE`; });
    await leg.isReady;
    const result = finish();
    const seen = await waiters(id);
    let shareRefused: string | null = null;
    try {
      await db.$transaction(async (tx) => { await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR KEY SHARE NOWAIT`; });
    } catch (err) {
      shareRefused = String((err as { meta?: { code?: string } }).meta?.code ?? (err as Error).message);
    }
    leg.release();
    await leg.done;
    expect(seen).toHaveLength(1); // finishConnect, parked on the leg row with the user row in hand
    // 55P03 lock_not_available: FOR KEY SHARE conflicts only with FOR UPDATE (FOR NO KEY UPDATE, FOR SHARE and FOR KEY SHARE grant it).
    expect(shareRefused).toMatch(/55P03|could not obtain lock/);
    expect(await result).toEqual({ ok: true });
  }, 30_000);
});
