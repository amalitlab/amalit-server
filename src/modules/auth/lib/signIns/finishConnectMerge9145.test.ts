/**
 * amalit-server#9145 (cor:aut:030:01): a connection finishing on an account and a merge into that same account
 * must not lose either one's write. Before the fix, `finishConnect` judged ALREADY_CONNECTED on a plain read made under
 * the account's anchor alone, and the merge took only the source's anchor: the merge's provider id could be
 * overwritten by the connection, with no refusal and no record.
 *
 * Lock order after the fix, for every path here: user authority anchors (sorted, as `lockAuthorityAnchors` takes
 * them), then dashboard layouts (merge only), then user rows (`ORDER BY id`), then the connection's leg row.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { lockAuthorityAnchors } from '../auth/authorityAnchors.js';
import { confirmFreshSignIn, recordIdpSignIn, type FreshSignInPurpose } from '../passkeys/freshSignIn.js';
import { mergeUsers } from '../../test/mergeConsent.js';
import { beginConnect, disconnectSignIn, finishConnect, recordConnectCallback, type ConnectProvider } from './signInLinks.js';

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const BROWSER = h('browser');

async function freshApple(userId: string, step: FreshSignInPurpose) {
  const { legId } = await recordIdpSignIn(db, { userId, method: 'apple', browserNonceHash: BROWSER, requestedFor: step });
  expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER, channel: 'idp' })).toBe(true);
}

const user = async (data: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { handle: `u-${randomBytes(6).toString('hex')}`, roles: [], ...data } })).id;
const row = (id: string) => db.user.findUniqueOrThrow({ where: { id } });

/** A connection started and called back, so only its confirmation is left to race. */
async function connectionAwaitingConfirm(userId: string, provider: ConnectProvider, subject: string) {
  await freshApple(userId, `connect:${provider}`);
  const legBrowserNonceHash = h(`leg-${randomBytes(8).toString('hex')}`);
  expect(await beginConnect(db, { userId, provider, browserNonceHash: BROWSER, legBrowserNonceHash })).toEqual({ ok: true });
  const back = await recordConnectCallback(db, { legBrowserNonceHash, provider, subject });
  if (typeof back === 'string') throw new Error(`callback ${back}`);
  return () => finishConnect(db, { legSecret: back.legSecret, legBrowserNonceHash, provider });
}

/** Hold a transaction open after `body` ran, until `release()`. */
function hold(body: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let ready!: () => void;
  const isReady = new Promise<void>((r) => { ready = r; });
  const done = db.$transaction(async (tx) => { await body(tx); ready(); await released; }, { timeout: 30_000, maxWait: 10_000 });
  return { isReady, release, done };
}

/** Wait until some backend waits on a lock of `locktype` (any type when omitted). */
async function someoneWaits(locktype?: string, ms = 5_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE NOT l.granted AND a.datname = current_database()
         AND (${locktype ?? null}::text IS NULL OR l.locktype = ${locktype ?? null})`;
    if (n > 0n) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

const deadlocks = async () => (await db.$queryRaw<Array<{ d: bigint }>>`
  SELECT deadlocks AS d FROM pg_stat_database WHERE datname = current_database()`)[0].d;

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'g');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g');
  vi.stubEnv('APPLE_CLIENT_ID', 'a');
  vi.stubEnv('APPLE_TEAM_ID', 'a');
  vi.stubEnv('APPLE_KEY_ID', 'a');
  vi.stubEnv('APPLE_PRIVATE_KEY', 'a');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('#9145 finishConnect and a write to the same row', () => {
  it('waits for a held row write that attaches the provider, then refuses ALREADY_CONNECTED and keeps it', async () => {
    const id = await user({ appleId: 'a-1' });
    const finish = await connectionAwaitingConfirm(id, 'google', 'g-NEW');
    // Standing in for a merge into this account: the row held FOR UPDATE and the merged-in Google id written.
    const merge = hold(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
      await tx.user.update({ where: { id }, data: { googleId: 'g-FROM-MERGE' } });
    });
    await merge.isReady;
    const result = finish();
    expect(await someoneWaits()).toBe(true);
    merge.release();
    await merge.done;
    expect(await result).toEqual({ refused: 'ALREADY_CONNECTED' });
    expect((await row(id)).googleId).toBe('g-FROM-MERGE');
    expect(await db.providerSignInRecord.count({ where: { userId: id, provider: 'google' } })).toBe(0);
    expect(await db.providerLinkLeg.count({ where: { userId: id, attachedAt: { not: null } } })).toBe(0);
  }, 30_000);

  it('control: disconnectSignIn behind a held write that adds a way in still disconnects, and keeps that way in', async () => {
    const id = await user({ appleId: 'a-1', googleId: 'g-1' });
    await freshApple(id, 'disconnect:google');
    const merge = hold(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
      await tx.user.update({ where: { id }, data: { githubId: 7, githubUsername: 'octo' } });
    });
    await merge.isReady;
    const result = disconnectSignIn(db, { userId: id, provider: 'google', browserNonceHash: BROWSER });
    expect(await someoneWaits()).toBe(true);
    merge.release();
    await merge.done;
    expect(await result).toEqual({ ok: true });
    expect(await row(id)).toMatchObject({ googleId: null, appleId: 'a-1', githubId: 7, githubUsername: 'octo' });
  }, 30_000);
});

describe('#9145 a merge takes the target account\'s anchor', () => {
  it('waits on the advisory anchor while a connection holds it, before it locks any user row', async () => {
    const source = await user({ googleId: 'g-SRC' });
    const target = await user({ appleId: 'a-1' });
    const admin = (await db.user.create({ data: { roles: ['ADMIN'] } })).id;
    // Standing in for a finishConnect on the target, between its anchor and its write.
    const connect = hold(async (tx) => { await lockAuthorityAnchors(tx, [{ kind: 'user', id: target }], 'exclusive'); });
    await connect.isReady;
    let settled = false;
    const merged = mergeUsers(db, { sourceUserId: source, targetUserId: target, actorUserId: admin }).finally(() => { settled = true; });
    const waited = await someoneWaits('advisory', 3_000);
    const rowWaits = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE c.relname = 'users' AND a.datname = current_database() AND l.pid <> pg_backend_pid() AND l.mode = 'RowShareLock'`;
    const beforeRelease = settled;
    connect.release();
    await connect.done;
    await merged;
    expect(waited).toBe(true);
    expect(beforeRelease).toBe(false);
    // The merge holds no user row while it waits (FOR UPDATE takes RowShareLock on the table).
    expect(rowWaits[0].n).toBe(0n);
    expect((await row(target)).googleId).toBe('g-SRC');
  }, 30_000);
});

describe('#9145 a real merge and a real finishConnect, concurrently', () => {
  // GitHub: the connection takes the login over from the source row (providerColumns), so it locks that row too.
  const cases: ConnectProvider[] = ['google', 'github'];
  for (const provider of cases) {
    it(`${provider}: never loses a write and never deadlocks`, async () => {
      const before = await deadlocks();
      for (let i = 0; i < 6; i++) {
        const source = await user(provider === 'github' ? { githubId: 7, githubUsername: `octo-${i}` } : { googleId: `g-SRC-${i}` });
        const target = await user({ appleId: `a-${i}` });
        const admin = (await db.user.create({ data: { roles: ['ADMIN'] } })).id;
        const subject = provider === 'github' ? `42${i}:octo-${i}` : `g-NEW-${i}`;
        const finish = await connectionAwaitingConfirm(target, provider, subject);
        const [result] = await Promise.all([
          finish(),
          mergeUsers(db, { sourceUserId: source, targetUserId: target, actorUserId: admin }),
        ]);
        const t = await row(target);
        if ('ok' in result) {
          // The connection committed first; the merge then kept the target's value (target wins).
          expect(provider === 'github' ? t.githubId : t.googleId).toBe(provider === 'github' ? Number(`42${i}`) : `g-NEW-${i}`);
        } else {
          expect(result).toEqual({ refused: 'ALREADY_CONNECTED' });
          expect(provider === 'github' ? t.githubId : t.googleId).toBe(provider === 'github' ? 7 : `g-SRC-${i}`);
        }
        await db.user.update({ where: { id: target }, data: { githubId: null, githubUsername: null } });
      }
      expect(await deadlocks()).toBe(before);
    }, 60_000);
  }
});
