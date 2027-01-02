/**
 * amalit-server#9061: the server pages that connect and remove a provider sign-in, driven over HTTP with real browser
 * cookies and the real provider callback; Google's token exchange and keys are stubbed.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import express from 'express';
import cookieParser from 'cookie-parser';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { confirmFreshSignIn, recordIdpSignIn, startEmailSignIn, type FreshSignInPurpose } from '../lib/passkeys/freshSignIn.js';
import { mountProviderSignInRoutes } from './providerSignInRoutes.js';
import { mountSignInLinkRoutes, signInPages } from './signInLinkRoutes.js';
import { connectableProviders } from '../lib/signIns/waysIn.js';

const ORIGIN = 'https://sign.example.test';
const PORTAL = 'https://portal.example.test';
const h = (v: string) => createHash('sha256').update(v).digest('hex');
const realFetch = globalThis.fetch;
let server: Server;
let base: string;
let google: { key: CryptoKey; jwk: JWK };
let claims: Record<string, unknown>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  google = { key: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid: 'google-kid', alg: 'RS256', use: 'sig' } };
});

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('FRONTEND_URL', PORTAL);
  vi.stubEnv('BASE_URL', 'https://api.example.test');
  vi.stubEnv('GOOGLE_CLIENT_ID', 'google-client');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-secret');
  vi.stubEnv('APPLE_PRIVATE_KEY', '');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'github-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'github-secret');
  vi.stubEnv('GITHUB_ORG', '');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(base)) return realFetch(input, init);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho_test' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 4242, login: 'octo-route', name: 'Octo', avatar_url: '' });
    if (url.includes('/certs')) return Response.json({ keys: [google.jwk] });
    const idToken = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'google-kid' })
      .setIssuer('https://accounts.google.com').setAudience('google-client').setIssuedAt().setExpirationTime('5m').sign(google.key);
    return Response.json({ id_token: idToken });
  });
  await boot();
});
/** The routes read their switches at mount. */
async function boot() {
  const app = express();
  app.use(cookieParser());
  mountProviderSignInRoutes(app);
  mountSignInLinkRoutes(app);
  server = httpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

/** A browser: it keeps what the server sets (paths and SameSite are the browser's job, pinned by the cookie options). */
class Browser {
  jar = new Map<string, string>();
  async send(method: 'GET' | 'POST', path: string, headers: Record<string, string> = {}) {
    const res = await realFetch(`${base}${path}`, {
      method, redirect: 'manual',
      headers: { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(method === 'POST' ? { origin: ORIGIN } : {}), ...headers },
    });
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split(/=(.*)/s);
      if (value) this.jar.set(name, value); else this.jar.delete(name);
    }
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  }
  /** Hold a confirmed fresh sign-in of `userId` made with Apple, requested for `step`. */
  async confirm(userId: string, step: FreshSignInPurpose) {
    const nonce = randomBytes(32).toString('base64url');
    const { legId } = await recordIdpSignIn(db, { userId, method: 'apple', browserNonceHash: h(nonce), requestedFor: step });
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: h(nonce), channel: 'idp' })).toBe(true);
    this.jar.set('amalit_ceremony_browser', nonce);
    return this;
  }
}

const user = async (handle: string, data: Record<string, unknown>) => (await db.user.create({ data: { handle, roles: [], ...data } })).id;
const googleIdOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).googleId;
const CONNECT = '/passkeys/sign-ins/connect/google';
const DISCONNECT = '/passkeys/sign-ins/disconnect/apple';

/** The provider round trip the start redirected to, finished in `browser`. */
async function callback(browser: Browser, start: { location: string | null }) {
  const to = new URL(start.location!);
  claims = { sub: 'g-new', email: 'me@gmail.test', email_verified: true, nonce: to.searchParams.get('nonce') };
  return browser.send('GET', `/auth/google/callback?code=c&state=${to.searchParams.get('state')}`);
}

describe('connect', () => {
  it('names the account, leaves for the provider, shows what came back, and attaches only on the confirmation', async () => {
    const id = await user('ana', { appleId: 'a-1' });
    const me = await new Browser().confirm(id, 'connect:google');
    const page = await me.send('GET', `${CONNECT}?return=account&account=${id}`);
    expect(page.text).toContain('@ana');
    const start = await me.send('POST', CONNECT);
    expect(start.status).toBe(303);
    expect(start.location).toContain('accounts.google.com');
    const back = await callback(me, start);
    expect(back.text).toContain('me@gmail.test');
    expect(await googleIdOf(id)).toBeNull();
    const done = await me.send('POST', `${CONNECT}/confirm`);
    expect(done.text).toContain(`${PORTAL}/app/account?signIn=connected&amp;provider=google`);
    expect(await googleIdOf(id)).toBe('g-new');
    // The fresh sign-in was for this one change, and the callback made no other.
    expect(await db.freshSignIn.count({ where: { userId: id, consumedAt: null } })).toBe(0);
  });

  // amalit-server#9920 (Victor's pin): a connect callback never counts as a fresh sign-in, so the check for a connection comes BEFORE the
  // sign-in leg in the callback. Worst case: the Google account it names belongs to another account, which a leg would sign in.
  // Mutant: the connection check moved after the leg (`completeConnectCallback` below the leg's `completeCeremonyLeg`).
  it('a connect callback with Google leaves no fresh sign-in behind, also for a Google id another account holds', async () => {
    const id = await user('ana', { appleId: 'a-1' });
    await user('bob', { googleId: 'g-new' });
    const me = await new Browser().confirm(id, 'connect:google');
    await me.send('GET', `${CONNECT}?return=account&account=${id}`);
    const start = await me.send('POST', CONNECT);
    await callback(me, start);
    expect(await db.freshSignIn.count({ where: { method: 'google' } })).toBe(0);
    expect(await googleIdOf(id)).toBeNull();
  });

  it('attaches nothing when another browser finishes the round trip', async () => {
    const id = await user('ana', { appleId: 'a-1' });
    const attacker = await new Browser().confirm(id, 'connect:google');
    await attacker.send('GET', `${CONNECT}?account=${id}`);
    const start = await attacker.send('POST', CONNECT);
    const victim = new Browser();
    await callback(victim, start);
    await victim.send('POST', `${CONNECT}/confirm`);
    await attacker.send('POST', `${CONNECT}/confirm`);
    expect(await googleIdOf(id)).toBeNull();
  });

  it('changes nothing when the fresh sign-in is of another account than the portal showed, or none was shown', async () => {
    const ana = await user('ana', { appleId: 'a-1' });
    const bea = await user('bea', { appleId: 'a-2' });
    const me = await new Browser().confirm(bea, 'connect:google');
    expect((await me.send('GET', `${CONNECT}?account=${ana}`)).text).toContain('signIn=account_mismatch');
    expect((await me.send('POST', CONNECT)).text).toContain('signIn=account_mismatch');
    const unnamed = await new Browser().confirm(bea, 'connect:google');
    expect((await unnamed.send('GET', CONNECT)).text).toContain('signIn=account_mismatch');
    expect((await unnamed.send('POST', CONNECT)).text).toContain('signIn=account_mismatch');
    expect(await db.freshSignIn.count({ where: { consumedAt: { not: null } } })).toBe(0);
  });

  it('changes nothing without a fresh sign-in, from another origin, or for a bearer credential', async () => {
    const id = await user('ana', { appleId: 'a-1' });
    const none = new Browser();
    expect((await none.send('GET', `${CONNECT}?account=${id}`)).text).toContain("Confirm it's you first");
    expect((await none.send('POST', CONNECT, { authorization: 'Bearer hdr_app_x' })).status).toBe(403);
    const me = await new Browser().confirm(id, 'connect:google');
    await me.send('GET', `${CONNECT}?account=${id}`);
    expect((await me.send('POST', CONNECT, { origin: 'https://evil.example' })).status).toBe(403);
    expect(await db.providerLinkLeg.count()).toBe(0);
  });

  it('asks for no confirmation when the page was not told which account', async () => {
    expect((await new Browser().send('GET', CONNECT)).text).toContain('signIn=account_mismatch');
  });

  it('refuses the confirming request from another origin', async () => {
    const id = await user('ana', { appleId: 'a-1' });
    const me = await new Browser().confirm(id, 'connect:google');
    await me.send('GET', `${CONNECT}?account=${id}`);
    await callback(me, await me.send('POST', CONNECT));
    expect((await me.send('POST', `${CONNECT}/confirm`, { origin: 'https://evil.example' })).text).toContain('signIn=fresh_sign_in_required');
    expect(await googleIdOf(id)).toBeNull();
  });

  it('offers nothing to connect while the fresh sign-in is not served', () => {
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    expect(connectableProviders()).toEqual([]);
  });

  it('connects GitHub through its own round trip, and attaches only on the confirmation', async () => {
    const id = await user('ana', { appleId: 'a-1' });
    const me = await new Browser().confirm(id, 'connect:github');
    const page = '/passkeys/sign-ins/connect/github';
    expect((await me.send('GET', `${page}?account=${id}`)).text).toContain('@ana');
    const start = await me.send('POST', page);
    expect(start.location).toContain('github.com/login/oauth/authorize');
    const back = await me.send('GET', `/auth/github/callback?code=c&state=${new URL(start.location!).searchParams.get('state')}`);
    expect(back.text).toContain('octo-route');
    expect((await db.user.findUniqueOrThrow({ where: { id } })).githubId).toBeNull();
    expect((await me.send('POST', `${page}/confirm`)).text).toContain('signIn=connected&amp;provider=github');
    expect(await db.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ githubId: 4242, githubUsername: 'octo-route' });
  });

  // amalit-server#9063: these are not passkey steps, so the legs' own switch serves them with passkey registration off.
  it('serves connect and disconnect, and leads back to them, with passkey registration off and the fresh sign-in on', async () => {
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    vi.stubEnv('FRESH_SIGN_IN_ENABLED', 'true');
    await new Promise((resolve) => server.close(resolve));
    await boot();
    const id = await user('ana', { appleId: 'a-1' });
    const page = '/passkeys/sign-ins/connect/github';
    const me = new Browser();
    expect((await me.send('GET', `${page}?account=${id}`)).text).toContain('value="connect-github"');
    await me.confirm(id, 'connect:github');
    const start = await me.send('POST', page);
    await me.send('GET', `/auth/github/callback?code=c&state=${new URL(start.location!).searchParams.get('state')}`);
    expect((await me.send('POST', `${page}/confirm`)).text).toContain('signIn=connected&amp;provider=github');
    expect(signInPages(base).map((p) => p.connectUrl !== null)).toContain(true);
  });

  it('serves a connect page only for a configured provider, and publishes only the addresses it serves', async () => {
    expect((await new Browser().send('GET', '/passkeys/sign-ins/connect/apple')).status).toBe(404);
    const at = 'https://api.example.test/passkeys/sign-ins';
    expect(signInPages('https://api.example.test')).toEqual([
      { provider: 'APPLE', connectUrl: null, disconnectUrl: `${at}/disconnect/apple` },
      { provider: 'GOOGLE', connectUrl: `${at}/connect/google`, disconnectUrl: `${at}/disconnect/google` },
      { provider: 'GITHUB', connectUrl: `${at}/connect/github`, disconnectUrl: `${at}/disconnect/github` },
    ]);
  });
});

describe('disconnect', () => {
  it('removes GitHub', async () => {
    const id = await user('ana', { githubId: 9, githubUsername: 'ana-gh', email: 'a@example.test' });
    vi.stubEnv('RESEND_API_KEY', 'r');
    vi.stubEnv('EMAIL_FROM', 'no-reply@example.test');
    const me = await new Browser().confirm(id, 'disconnect:github');
    await me.send('GET', `/passkeys/sign-ins/disconnect/github?account=${id}`);
    expect((await me.send('POST', '/passkeys/sign-ins/disconnect/github')).text).toContain('signIn=disconnected');
    expect((await db.user.findUniqueOrThrow({ where: { id } })).githubId).toBeNull();
  });

  it('after an emailed link, offers only the account\'s own providers and support', async () => {
    const id = await user('ana', { googleId: 'g-1', email: 'a@example.test', identityProvider: 'GOOGLE' });
    const nonce = randomBytes(32).toString('base64url');
    const { token } = await startEmailSignIn(db, { userId: id, browserNonceHash: h(nonce), requestedFor: 'connect:google' });
    expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: h(nonce), channel: 'email' })).toBe(true);
    const me = new Browser();
    me.jar.set('amalit_ceremony_browser', nonce);
    const { text } = await me.send('GET', `${CONNECT}?account=${id}`);
    expect(text).toContain('Confirm with Google');
    expect(text).not.toContain('Confirm with GitHub');
    expect(text).not.toContain('email-form');
    expect(text).toContain('support');
  });

  it('after an emailed link, goes ahead when the provider sign-in was itself added by one', async () => {
    vi.stubEnv('RESEND_API_KEY', 'r');
    vi.stubEnv('EMAIL_FROM', 'no-reply@example.test');
    const id = await user('ana', { googleId: 'g-1', email: 'a@example.test', identityProvider: 'EMAIL' });
    await db.providerSignInRecord.create({ data: { userId: id, provider: 'google', addedVia: 'emailed_link' } });
    const nonce = randomBytes(32).toString('base64url');
    const { token } = await startEmailSignIn(db, { userId: id, browserNonceHash: h(nonce), requestedFor: 'disconnect:google' });
    expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: h(nonce), channel: 'email' })).toBe(true);
    const me = new Browser();
    me.jar.set('amalit_ceremony_browser', nonce);
    expect((await me.send('GET', `/passkeys/sign-ins/disconnect/google?account=${id}`)).text).toContain('Remove the Google sign-in');
    expect((await me.send('POST', '/passkeys/sign-ins/disconnect/google')).text).toContain('signIn=disconnected');
  });

  it('removes nothing on the page, and removes on the confirmation', async () => {
    vi.stubEnv('APPLE_CLIENT_ID', 'a');
    vi.stubEnv('APPLE_TEAM_ID', 'a');
    vi.stubEnv('APPLE_KEY_ID', 'a');
    vi.stubEnv('APPLE_PRIVATE_KEY', 'a');
    const id = await user('ana', { appleId: 'a-1', googleId: 'g-1' });
    const me = await new Browser().confirm(id, 'disconnect:apple');
    expect((await me.send('GET', `${DISCONNECT}?account=${id}`)).text).toContain('Remove the Apple sign-in');
    expect((await db.user.findUniqueOrThrow({ where: { id } })).appleId).toBe('a-1');
    expect((await me.send('POST', DISCONNECT)).text).toContain('signIn=disconnected');
    expect((await db.user.findUniqueOrThrow({ where: { id } })).appleId).toBeNull();
  });

  it('refuses the last way in with its own text, on the page and on the act', async () => {
    vi.stubEnv('APPLE_CLIENT_ID', 'a');
    vi.stubEnv('APPLE_TEAM_ID', 'a');
    vi.stubEnv('APPLE_KEY_ID', 'a');
    vi.stubEnv('APPLE_PRIVATE_KEY', 'a');
    const id = await user('ana', { appleId: 'a-1' });
    const me = await new Browser().confirm(id, 'disconnect:apple');
    expect((await me.send('GET', `${DISCONNECT}?account=${id}`)).text).toContain('only way to sign in');
    expect((await me.send('POST', DISCONNECT)).text).toContain('signIn=last_way_in');
    expect((await db.user.findUniqueOrThrow({ where: { id } })).appleId).toBe('a-1');
  });
});
