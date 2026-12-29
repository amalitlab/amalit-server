/**
 * amalit-server#9186 (follow-up to #9081, #9062): pin two first-sign-in behaviours of `createFreshUser`, per provider
 * (`google.ts` and `apple.ts` have the same shape).
 *
 * 1. An unverified provider address is never stored on the new account. The existing refusal test has another account
 *    holding the address, so the unique index alone keeps it off; here no one holds it, so only `emailVerified` does.
 * 2. The same-provider-id race: a first sign-in whose insert loses to a concurrent first sign-in of the same provider
 *    account returns the winner's account. A real transaction inserts the winner's row and stays open; the sign-in's
 *    insert waits on the unique index (seen in pg_locks: a barrier, not a sleep) and the waiter is that insert, blocked
 *    by the winner's own backend (#9313); the winner then commits, and the sign-in's P2002 must resolve to the winner.
 *
 * Test-only: no source changes.
 */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolveGoogleUser, type GoogleIdentity } from './google.js';
import { resolveAppleUser, type AppleIdentity } from './apple.js';

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

const google = (over: Partial<GoogleIdentity> = {}): GoogleIdentity => ({
  sub: `g-${randomBytes(6).toString('hex')}`, email: null, emailVerified: false, name: 'Ada', picture: null, authTime: null, ...over,
});
const apple = (over: Partial<AppleIdentity> = {}): AppleIdentity => ({
  sub: `a-${randomBytes(6).toString('hex')}`, email: null, emailVerified: false, isPrivateEmail: false, ...over,
});

type Provider = {
  name: 'google' | 'apple';
  column: 'googleId' | 'appleId';
  signIn: (over: { email?: string | null; emailVerified?: boolean; sub?: string }) => Promise<{ id: string; email: string | null }>;
};
const providers: Provider[] = [
  { name: 'google', column: 'googleId', signIn: (over) => resolveGoogleUser(google(over)) },
  { name: 'apple', column: 'appleId', signIn: (over) => resolveAppleUser(apple(over), 'Ada') },
];

/** Hold a transaction open after `body` ran, until `release()`; its result is the body's, and `isReady` resolves with it. */
function hold<T>(body: (tx: Tx) => Promise<T>) {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let ready!: (out: T) => void;
  const isReady = new Promise<T>((r) => { ready = r; });
  const done = db.$transaction(async (tx) => { const out = await body(tx); ready(out); await released; return out; }, { timeout: 30_000, maxWait: 10_000 });
  return { isReady, release, done };
}

/**
 * Wait until the sign-in's INSERT into users waits on the transaction of the backend `blockerPid` (the winner): polled, no
 * fixed sleep. Another backend waiting on any other lock does not count, and neither does a statement that is not that insert (#9313).
 */
async function insertWaitsOn(blockerPid: number, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(DISTINCT l.pid) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE NOT l.granted AND a.datname = current_database() AND l.pid <> pg_backend_pid()
         AND l.locktype IN ('transactionid', 'speculative token')
         AND ${blockerPid}::int = ANY (pg_blocking_pids(l.pid))
         AND a.query ILIKE 'INSERT INTO%users%'`;
    if (n > 0n) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

beforeEach(async () => { await cleanDb(db); });

for (const p of providers) {
  describe(`#9186 ${p.name}: first sign-in`, () => {
    it('stores no unverified provider address on the new account, even when no other account holds it', async () => {
      const email = `ada-${randomBytes(4).toString('hex')}@example.com`;
      const user = await p.signIn({ email, emailVerified: false });
      expect(user.email).toBeNull();
      expect(await db.user.count({ where: { email } })).toBe(0);
    });

    it('control: a verified address no one holds is stored', async () => {
      const email = `ada-${randomBytes(4).toString('hex')}@example.com`;
      expect((await p.signIn({ email, emailVerified: true })).email).toBe(email);
    });

    it('a sign-in that loses the same-provider-id insert race returns the winner\'s account', async () => {
      const sub = `${p.name}-race-${randomBytes(6).toString('hex')}`;
      // The concurrent first sign-in, as far as its insert: the row written, not yet committed.
      const winner = hold(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        const user = await tx.user.create({
          data: { [p.column]: sub, handle: `win-${randomBytes(4).toString('hex')}`, identityProvider: p.name === 'google' ? 'GOOGLE' : 'APPLE', roles: ['READER'] },
        });
        return { pid, user };
      });
      const { pid: winnerPid } = await winner.isReady;
      const losing = p.signIn({ sub });
      expect(await insertWaitsOn(winnerPid)).toBe(true); // its insert waits on the winner's uncommitted unique key
      winner.release();
      const won = (await winner.done).user;
      expect((await losing).id).toBe(won.id);
      expect(await db.user.count({ where: { [p.column]: sub } })).toBe(1);
    }, 30_000);
  });
}
