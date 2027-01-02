/**
 * amalit-server#9334 (follow-up from the LOCAL review of #9328): pin the MODE of the account anchor `lockedUser` takes in `signInLinks.ts`.
 *
 * `lockedUser` takes the account's authority anchor EXCLUSIVE (`lockAuthorityAnchors(tx, [{ kind: 'user', id }], 'exclusive')`), the same lock
 * every account-control path takes, so a connection and an account change on one account run one after the other. Under 'shared' two such
 * transactions would run side by side, and `lockedUser9187.test.ts` and `firstSignIn9186.test.ts` stay green (they pin the ORDER and the row lock).
 *
 * The pin: another transaction holds the same account's anchor SHARED (`pg_advisory_xact_lock_shared`, the key `authorityAnchorDomain('user')`
 * and the id, as the code takes it). `finishConnect` must be seen WAITING on that advisory lock: exclusive conflicts with a shared holder,
 * a shared ask would be granted at once. Mutant: `'exclusive'` to `'shared'` in `lockedUser` (red: no waiter, the connection completes).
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

/** The backends of this database waiting on an ADVISORY lock: polled, no sleep. Empty after `ms`. */
async function advisoryWaiters(ms = 5_000): Promise<number[]> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>`
      SELECT DISTINCT w.pid FROM pg_locks w JOIN pg_stat_activity s ON s.pid = w.pid
       WHERE NOT w.granted AND w.locktype = 'advisory' AND s.datname = current_database() AND w.pid <> pg_backend_pid()`;
    if (rows.length) return rows.map((r) => r.pid);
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

describe('#9334 lockedUser takes the account anchor exclusive', () => {
  it('finishConnect waits behind a shared holder of the same account anchor', async () => {
    const id = await user({ appleId: 'a-1' });
    const finish = await connectionAwaitingConfirm(id);
    const domain = authorityAnchorDomain('user');
    const shared = hold(async (tx) => { await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${domain}), hashtext(${id}))`; });
    await shared.isReady;
    let result: ReturnType<typeof finish> | undefined;
    let seen: number[] = [];
    try {
      result = finish();
      seen = await advisoryWaiters();
    } finally {
      shared.release();
      await shared.done;
    }
    expect(await result).toEqual({ ok: true });
    // One waiter: finishConnect, asking for the anchor exclusive while the shared hold stands. Under 'shared' there is none and it has already finished.
    expect(seen).toHaveLength(1);
  }, 30_000);

  it('does not wait behind a shared holder of ANOTHER account\'s anchor (the pin sees this account\'s key, not any advisory lock)', async () => {
    const id = await user({ appleId: 'a-1' });
    const other = await user({ appleId: 'a-2' });
    const finish = await connectionAwaitingConfirm(id);
    const domain = authorityAnchorDomain('user');
    const shared = hold(async (tx) => { await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${domain}), hashtext(${other}))`; });
    await shared.isReady;
    try {
      expect(await finish()).toEqual({ ok: true });
    } finally {
      shared.release();
      await shared.done;
    }
  }, 30_000);
});
