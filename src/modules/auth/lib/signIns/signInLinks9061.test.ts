/**
 * amalit-server#9061 (cor:aut:030:01, cor:aut:040:09): connecting and removing a provider sign-in, and the record of
 * how each came to the account. The doors that call these are a separate part of the issue.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { confirmFreshSignIn, recordIdpSignIn, startEmailSignIn, type FreshSignInPurpose } from '../passkeys/freshSignIn.js';
import { beginConnect, disconnectSignIn, finishConnect, recordConnectCallback } from './signInLinks.js';
import { readMySignIns } from './mySignIns.js';

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const BROWSER = h('browser');

/** A confirmed fresh sign-in of `userId` in `browser`, made with `method` and requested for `step`. */
async function fresh(userId: string, method: 'google' | 'apple' | 'github' | 'email', browser: string, step: FreshSignInPurpose) {
  const secret = method === 'email'
    ? (await startEmailSignIn(db, { userId, browserNonceHash: browser, requestedFor: step })).token
    : (await recordIdpSignIn(db, { userId, method, browserNonceHash: browser, requestedFor: step })).legId;
  expect(await confirmFreshSignIn(db, { legSecret: secret, browserNonceHash: browser, channel: method === 'email' ? 'email' : 'idp' })).toBe(true);
}

const user = async (data: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { handle: `u-${randomBytes(6).toString('hex')}`, roles: [], ...data } })).id;
const row = (id: string) => db.user.findUniqueOrThrow({ where: { id } });
const records = (userId: string) => db.providerSignInRecord.findMany({ where: { userId } });
const spent = async (userId: string) => (await db.freshSignIn.findMany({ where: { userId, consumedAt: { not: null } } })).map((r) => r.consumedFor);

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
  vi.stubEnv('RESEND_API_KEY', 'r');
  vi.stubEnv('EMAIL_FROM', 'no-reply@example.test');
});
afterEach(() => { vi.unstubAllEnvs(); });

/** The whole connection: start, the provider's callback, the confirmation. */
async function connect(userId: string, subject = 'g-1', browserNonceHash = BROWSER) {
  const legBrowserNonceHash = h(`leg-${randomBytes(8).toString('hex')}`);
  const begun = await beginConnect(db, { userId, provider: 'google', browserNonceHash, legBrowserNonceHash });
  if (!('ok' in begun)) return begun;
  const back = await recordConnectCallback(db, { legBrowserNonceHash, provider: 'google', subject });
  if (typeof back === 'string') throw new Error(`callback ${back}`);
  return finishConnect(db, { legSecret: back.legSecret, legBrowserNonceHash, provider: 'google' });
}
const disconnect = (userId: string, provider: 'google' | 'apple' | 'github', browserNonceHash = BROWSER) =>
  disconnectSignIn(db, { userId, provider, browserNonceHash });

describe('connect', () => {
  it('attaches the provider id, spends the fresh sign-in for that provider and leaves email and identityProvider alone', async () => {
    const id = await user({ appleId: 'a-1', identityProvider: 'APPLE' });
    await fresh(id, 'apple', BROWSER, 'connect:google');
    expect(await connect(id)).toEqual({ ok: true });
    expect(await row(id)).toMatchObject({ googleId: 'g-1', appleId: 'a-1', email: null, identityProvider: 'APPLE' });
    expect(await spent(id)).toEqual(['connect:google']);
    // It allows one change.
    expect(await disconnect(id, 'google')).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
  });

  it('attaches nothing from the callback alone, from another browser, or twice', async () => {
    const id = await user({ appleId: 'a-1' });
    await fresh(id, 'apple', BROWSER, 'connect:google');
    expect(await beginConnect(db, { userId: id, provider: 'google', browserNonceHash: BROWSER, legBrowserNonceHash: h('leg') })).toEqual({ ok: true });
    expect(await recordConnectCallback(db, { legBrowserNonceHash: h('other'), provider: 'google', subject: 'g-x' })).toBe('NOT_A_LINK');
    expect(await recordConnectCallback(db, { legBrowserNonceHash: h('leg'), provider: 'apple', subject: 'a-x' })).toBe('refused');
    const back = await recordConnectCallback(db, { legBrowserNonceHash: h('leg'), provider: 'google', subject: 'g-x' });
    if (typeof back === 'string') throw new Error(back);
    expect((await row(id)).googleId).toBeNull();
    expect(await recordConnectCallback(db, { legBrowserNonceHash: h('leg'), provider: 'google', subject: 'g-y' })).toBe('refused');
    const finish = (legBrowserNonceHash: string) => finishConnect(db, { legSecret: back.legSecret, legBrowserNonceHash, provider: 'google' });
    expect(await finish(h('other'))).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    expect(await finish(h('leg'))).toEqual({ ok: true });
    await db.user.update({ where: { id }, data: { googleId: null } });
    expect(await finish(h('leg'))).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    expect((await row(id)).googleId).toBeNull();
  });

  it('attaches nothing once the started connection has expired, or the account got that provider meanwhile', async () => {
    const id = await user({ appleId: 'a-1' });
    const expire = () => db.$executeRaw`UPDATE provider_link_legs SET created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour'`;
    const start = async (name: string) => {
      await fresh(id, 'apple', BROWSER, 'connect:google');
      expect(await beginConnect(db, { userId: id, provider: 'google', browserNonceHash: BROWSER, legBrowserNonceHash: h(name) })).toEqual({ ok: true });
      return () => recordConnectCallback(db, { legBrowserNonceHash: h(name), provider: 'google', subject: 'g-late' });
    };
    const late = await start('late-callback');
    await expire();
    expect(await late()).toBe('refused');

    const confirmLate = await (await start('late-confirm'))();
    if (typeof confirmLate === 'string') throw new Error(confirmLate);
    await expire();
    expect(await finishConnect(db, { legSecret: confirmLate.legSecret, legBrowserNonceHash: h('late-confirm'), provider: 'google' }))
      .toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });

    const overtaken = await (await start('overtaken'))();
    if (typeof overtaken === 'string') throw new Error(overtaken);
    await db.user.update({ where: { id }, data: { googleId: 'g-first' } });
    expect(await finishConnect(db, { legSecret: overtaken.legSecret, legBrowserNonceHash: h('overtaken'), provider: 'google' }))
      .toEqual({ refused: 'ALREADY_CONNECTED' });
    expect((await row(id)).googleId).toBe('g-first');
  });

  it('refuses without a fresh sign-in, with one from another browser, or with one of another account', async () => {
    const id = await user({ appleId: 'a-1' });
    const other = await user({ appleId: 'a-2' });
    expect(await connect(id)).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    await fresh(id, 'apple', h('elsewhere'), 'connect:google');
    await fresh(other, 'apple', BROWSER, 'connect:google');
    expect(await connect(id)).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    expect((await row(id)).googleId).toBeNull();
    expect(await spent(other)).toEqual([]);
  });

  it('takes an emailed-link fresh sign-in only when the account has no provider sign-in', async () => {
    const withApple = await user({ appleId: 'a-1', email: 'w@example.test', identityProvider: 'APPLE' });
    await fresh(withApple, 'email', BROWSER, 'connect:google');
    expect(await connect(withApple)).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    const emailOnly = await user({ email: 'e@example.test', identityProvider: 'EMAIL' });
    await fresh(emailOnly, 'email', BROWSER, 'connect:google');
    expect(await connect(emailOnly, 'g-2')).toEqual({ ok: true });
    expect(await row(emailOnly)).toMatchObject({ googleId: 'g-2', identityProvider: 'EMAIL' });
  });

  it('refuses a provider account another account holds, identically under a race, and records nothing', async () => {
    await user({ googleId: 'g-1' });
    const id = await user({ appleId: 'a-1' });
    await fresh(id, 'apple', BROWSER, 'connect:google');
    expect(await connect(id)).toEqual({ refused: 'PROVIDER_ACCOUNT_TAKEN' });
    expect((await row(id)).googleId).toBeNull();
    expect(await records(id)).toEqual([]);

    const a = await user({ appleId: 'a-3' });
    const b = await user({ appleId: 'a-4' });
    await fresh(a, 'apple', BROWSER, 'connect:google');
    await fresh(b, 'apple', h('b'), 'connect:google');
    const results = await Promise.all([connect(a, 'g-race'), connect(b, 'g-race', h('b'))]);
    expect(results.filter((r) => 'ok' in r)).toHaveLength(1);
    expect(results.filter((r) => !('ok' in r))).toEqual([{ refused: 'PROVIDER_ACCOUNT_TAKEN' }]);
  });

  it('holds one sign-in per provider', async () => {
    // Judged at the start, before the fresh sign-in is spent.
    const id = await user({ googleId: 'g-old', appleId: 'a-1' });
    await fresh(id, 'apple', BROWSER, 'connect:google');
    expect(await connect(id, 'g-new')).toEqual({ refused: 'ALREADY_CONNECTED' });
    expect((await row(id)).googleId).toBe('g-old');
    expect(await spent(id)).toEqual([]);
  });

  it.each([
    ['an emailed link', 'email', null, 'emailed_link'],
    ['a sign-in that was added by a matching email', 'apple', 'email_match', 'helped'],
    ['a sign-in that came through a merge', 'apple', 'merge', 'helped'],
    ['a sign-in added by an emailed link', 'apple', 'emailed_link', 'helped'],
    ['a sign-in that was itself helped', 'apple', 'helped', 'helped'],
    ['the sign-in the account was made with', 'apple', 'signup', 'provider_fresh_sign_in'],
    ['a sign-in with no record that did not make the account', 'apple', null, 'helped'],
    ['a sign-in with no record of the provider that made the account', 'apple', null, 'provider_fresh_sign_in', 'APPLE'],
  ] as const)('records how it came: with the help of %s', async (_c, method, helperRecord, via, createdBy?) => {
    const id = await user(method === 'email' ? { email: 'm@example.test' } : { appleId: 'a-1', identityProvider: createdBy ?? 'EMAIL' });
    if (helperRecord) await db.providerSignInRecord.create({ data: { userId: id, provider: 'apple', addedVia: helperRecord } });
    await fresh(id, method, BROWSER, 'connect:google');
    expect(await connect(id)).toEqual({ ok: true });
    const [mine] = (await records(id)).filter((r) => r.provider === 'google');
    expect(mine.addedVia).toBe(via);
    expect(mine.addedAt).toBeInstanceOf(Date);
  });
});

// The GitHub leg (after #9058): the subject is GitHub's numeric id and the login, `<id>:<login>`.
describe('connect GitHub', () => {
  const github = async (userId: string, subject: string) => {
    await fresh(userId, 'apple', BROWSER, 'connect:github');
    const legBrowserNonceHash = h(`gh-${randomBytes(8).toString('hex')}`);
    const begun = await beginConnect(db, { userId, provider: 'github', browserNonceHash: BROWSER, legBrowserNonceHash });
    if (!('ok' in begun)) return begun;
    const back = await recordConnectCallback(db, { legBrowserNonceHash, provider: 'github', subject });
    if (typeof back === 'string') throw new Error(back);
    return finishConnect(db, { legSecret: back.legSecret, legBrowserNonceHash, provider: 'github' });
  };
  const person = () => user({ appleId: 'a-gh', identityProvider: 'APPLE' });

  it('attaches the id and the login', async () => {
    const id = await person();
    expect(await github(id, '41:octo-new')).toEqual({ ok: true });
    expect(await row(id)).toMatchObject({ githubId: 41, githubUsername: 'octo-new', identityProvider: 'APPLE' });
    expect((await records(id)).map((r) => [r.provider, r.addedVia])).toEqual([['github', 'provider_fresh_sign_in']]);
    expect(await spent(id)).toEqual(['connect:github']);
  });

  it('takes the login over from a row that signs in by its own GitHub id', async () => {
    const stale = await user({ githubId: 5, githubUsername: 'renamed' });
    const id = await person();
    expect(await github(id, '42:renamed')).toEqual({ ok: true });
    expect(await row(stale)).toMatchObject({ githubId: 5, githubUsername: null });
    expect((await row(id)).githubUsername).toBe('renamed');
  });

  it.each([
    ['another account holds the GitHub id', { githubId: 43, githubUsername: 'x' }, '43:fresh-login'],
    ['another account, with no id yet, is claimed by that login', { githubUsername: 'seeded' }, '44:seeded'],
  ])('is refused when %s', async (_c, holder, subject) => {
    const other = await user(holder);
    const before = await row(other);
    const id = await person();
    expect(await github(id, subject)).toEqual({ refused: 'PROVIDER_ACCOUNT_TAKEN' });
    expect(await row(other)).toEqual(before);
    expect(await row(id)).toMatchObject({ githubId: null, githubUsername: null });
  });
});

describe('amalit-server#9738: a person suspended on this server', () => {
  it('adds and removes no sign-in, and spends no fresh sign-in; after the lift they can', async () => {
    const id = await user({ googleId: 'g-1', appleId: 'a-1', email: 'k@example.test', identityProvider: 'GOOGLE' });
    await db.providerSignInRecord.createMany({ data: [
      { userId: id, provider: 'google', addedVia: 'signup' }, { userId: id, provider: 'apple', addedVia: 'provider_fresh_sign_in' },
    ] });
    await fresh(id, 'apple', BROWSER, 'disconnect:google');
    await fresh(id, 'apple', BROWSER, 'connect:github');
    await db.user.update({ where: { id }, data: { localSuspendedAt: new Date() } });
    expect(await disconnect(id, 'google')).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    expect('ok' in (await beginConnect(db, { userId: id, provider: 'github', browserNonceHash: BROWSER, legBrowserNonceHash: h('leg-s') }))).toBe(false);
    expect(await row(id)).toMatchObject({ googleId: 'g-1', appleId: 'a-1' });
    expect(await spent(id)).toEqual([]);
    await db.user.update({ where: { id }, data: { localSuspendedAt: null } });
    expect(await disconnect(id, 'google')).toEqual({ ok: true });
  });
});

describe('disconnect', () => {
  it('removes the provider and its record, leaving email and identityProvider', async () => {
    const id = await user({ googleId: 'g-1', appleId: 'a-1', email: 'k@example.test', identityProvider: 'GOOGLE' });
    await db.providerSignInRecord.createMany({ data: [
      { userId: id, provider: 'google', addedVia: 'signup' }, { userId: id, provider: 'apple', addedVia: 'provider_fresh_sign_in' },
    ] });
    await fresh(id, 'apple', BROWSER, 'disconnect:google');
    expect(await disconnect(id, 'google')).toEqual({ ok: true });
    expect(await row(id)).toMatchObject({ googleId: null, appleId: 'a-1', email: 'k@example.test', identityProvider: 'GOOGLE' });
    expect((await records(id)).map((r) => r.provider)).toEqual(['apple']);
    expect(await spent(id)).toEqual(['disconnect:google']);
  });

  it('removes the last provider only when an email address is a way in; a passkey is not one', async () => {
    const none = await user({ appleId: 'a-1' });
    await fresh(none, 'apple', BROWSER, 'disconnect:apple');
    expect(await disconnect(none, 'apple')).toEqual({ refused: 'LAST_WAY_IN' });
    expect((await row(none)).appleId).toBe('a-1');
    expect(await spent(none)).toEqual([]);
    const mail = await user({ appleId: 'a-2', email: 'l@example.test' });
    await fresh(mail, 'apple', h('m'), 'disconnect:apple');
    expect(await disconnect(mail, 'apple', h('m'))).toEqual({ ok: true });
  });

  it('does not count a way this deployment does not offer', async () => {
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('APPLE_PRIVATE_KEY', '');
    const id = await user({ googleId: 'g-1', appleId: 'a-1', email: 'n@example.test' });
    await fresh(id, 'google', BROWSER, 'disconnect:google');
    expect(await disconnect(id, 'google')).toEqual({ refused: 'LAST_WAY_IN' });
  });

  it('refuses an emailed-link fresh sign-in, and a provider that is not connected', async () => {
    const id = await user({ googleId: 'g-1', email: 'o@example.test', identityProvider: 'GOOGLE' });
    await fresh(id, 'email', BROWSER, 'disconnect:google');
    expect(await disconnect(id, 'google')).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    expect(await disconnect(id, 'apple')).toEqual({ refused: 'NOT_CONNECTED' });
  });

  it('removes GitHub with its username, which signs in too', async () => {
    const id = await user({ githubId: 7, githubUsername: 'octo9061', email: 'p@example.test' });
    await fresh(id, 'github', BROWSER, 'disconnect:github');
    expect(await disconnect(id, 'github')).toEqual({ ok: true });
    expect(await row(id)).toMatchObject({ githubId: null, githubUsername: null });
  });

  it('takes a GitHub username alone as a GitHub sign-in, because it signs in', async () => {
    const id = await user({ githubUsername: 'only9061', email: 'v@example.test' });
    await fresh(id, 'github', BROWSER, 'disconnect:github');
    expect(await disconnect(id, 'github')).toEqual({ ok: true });
    expect((await row(id)).githubUsername).toBeNull();
  });

  it('two concurrent removals never leave the account with no way in', async () => {
    for (let i = 0; i < 5; i++) {
      const id = await user({ googleId: `g-c${i}`, appleId: `a-c${i}` });
      await fresh(id, 'apple', h(`x${i}`), 'disconnect:google');
      await fresh(id, 'apple', h(`y${i}`), 'disconnect:apple');
      const results = await Promise.all([disconnect(id, 'google', h(`x${i}`)), disconnect(id, 'apple', h(`y${i}`))]);
      expect(results.filter((r) => 'ok' in r)).toHaveLength(1);
      const left = await row(id);
      expect([left.googleId, left.appleId].filter(Boolean)).toHaveLength(1);
    }
  });
});

// QAJX = as-email, QAJV = creating: a change is confirmed only by a sign-in at least as strong as the account's own.
describe('which fresh sign-in can confirm a change', () => {
  const record = (userId: string, provider: string, addedVia: string) =>
    db.providerSignInRecord.create({ data: { userId, provider, addedVia } });

  it.each(['emailed_link', 'email_match', 'merge', 'helped'])('takes an emailed link when the only provider sign-in was added as %s', async (via) => {
    // The account was made with Google once; the Google id it has now came later, and the record says how.
    const id = await user({ googleId: 'g-1', email: 'q@example.test', identityProvider: 'GOOGLE' });
    await record(id, 'google', via);
    await fresh(id, 'email', BROWSER, 'disconnect:google');
    expect(await disconnect(id, 'google')).toEqual({ ok: true });
  });

  it.each(['signup', 'provider_fresh_sign_in'])('takes no emailed link when a sign-in is recorded as %s', async (via) => {
    const id = await user({ googleId: 'g-1', email: 'r@example.test', identityProvider: 'EMAIL' });
    await record(id, 'google', via);
    await fresh(id, 'email', BROWSER, 'disconnect:google');
    expect(await disconnect(id, 'google')).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
  });

  it('takes only a strong sign-in while the account has one', async () => {
    const id = await user({ googleId: 'g-1', appleId: 'a-1', email: 's@example.test', identityProvider: 'GOOGLE' });
    await record(id, 'apple', 'emailed_link');
    await fresh(id, 'apple', BROWSER, 'disconnect:apple');
    expect(await disconnect(id, 'apple')).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    await fresh(id, 'google', h('strong'), 'disconnect:apple');
    expect(await disconnect(id, 'apple', h('strong'))).toEqual({ ok: true });
  });

  it('takes the weaker provider itself when the account has no stronger one', async () => {
    const id = await user({ appleId: 'a-1', identityProvider: 'EMAIL', email: 't@example.test' });
    await record(id, 'apple', 'emailed_link');
    await fresh(id, 'apple', BROWSER, 'connect:google');
    expect(await connect(id)).toEqual({ ok: true });
  });
});

// A past merge may have filled identityProvider. Where that cannot be told, a new sign-in never takes strength from it.
describe('a sign-in added with the help of one a merge may have made look original', () => {
  it.each([
    ['the merged account had the same kind', 'GOOGLE', 'helped'],
    ['the merged account says nothing any more (erased)', null, 'helped'],
    ['the merged account had another kind', 'APPLE', 'provider_fresh_sign_in'],
  ] as const)('%s', async (_c, sourceKind, via) => {
    const id = await user({ appleId: 'a-1', identityProvider: 'GOOGLE', googleId: 'g-own', email: 'u@example.test' });
    await db.user.update({ where: { id }, data: { appleId: null } });
    const source = await user({ identityProvider: sourceKind, deletedAt: new Date() });
    await db.userMerge.create({ data: { sourceUserId: source, targetUserId: id } });
    // For a change to the sign-ins it is still strong: an emailed link is not enough.
    await fresh(id, 'email', h('mail'), 'disconnect:google');
    expect(await disconnect(id, 'google', h('mail'))).toEqual({ refused: 'FRESH_SIGN_IN_REQUIRED' });
    await fresh(id, 'google', BROWSER, 'connect:apple');
    const legBrowserNonceHash = h('leg-unclear');
    expect(await beginConnect(db, { userId: id, provider: 'apple', browserNonceHash: BROWSER, legBrowserNonceHash })).toEqual({ ok: true });
    const back = await recordConnectCallback(db, { legBrowserNonceHash, provider: 'apple', subject: 'a-new' });
    if (typeof back === 'string') throw new Error(back);
    expect(await finishConnect(db, { legSecret: back.legSecret, legBrowserNonceHash, provider: 'apple' })).toEqual({ ok: true });
    expect((await records(id)).map((r) => [r.provider, r.addedVia])).toEqual([['apple', via]]);
  });
});

describe('the read', () => {
  it('names the connected providers, their dates, and whether each can be removed, never how it came', async () => {
    const id = await user({ googleId: 'g-1', appleId: 'a-1' });
    await db.providerSignInRecord.create({ data: { userId: id, provider: 'google', addedVia: 'merge' } });
    const read = await readMySignIns(db, id);
    expect(read.signIns).toEqual([
      { provider: 'APPLE', addedAt: null, canDisconnect: true, disconnectBlockedReason: null },
      { provider: 'GOOGLE', addedAt: expect.any(Date), canDisconnect: true, disconnectBlockedReason: null },
    ]);
    expect(read.hasEmail).toBe(false);
    expect(JSON.stringify(read)).not.toContain('merge');
  });

  it('says why the last way cannot be removed, and lists as connectable only what is configured', async () => {
    // The connect pages are served only with the fresh sign-in (the passkey-registration switch).
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    vi.stubEnv('PASSKEY_RP_ID', 'example.test');
    vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'https://sign.example.test');
    const id = await user({ appleId: 'a-1' });
    const read = await readMySignIns(db, id);
    expect(read.signIns[0]).toMatchObject({ canDisconnect: false, disconnectBlockedReason: expect.any(String) });
    expect(read.connectable).toContain('GITHUB');
    vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', '');
    expect((await readMySignIns(db, id)).connectable).not.toContain('GITHUB');
  });
});
