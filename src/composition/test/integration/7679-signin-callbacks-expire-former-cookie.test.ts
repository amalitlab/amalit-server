/**
 * #7679 — the sign-in callbacks write the auth cookie through `setRenamedCookie`, which sets `amalit_token` AND expires the
 * former `hadron_token` (#4534). If a callback goes back to a bare `res.cookie`, a browser keeps an earlier account's
 * `hadron_token` beside the new one. Nothing else pins it: the provider tests stop before the cookie, and the existing
 * cookie assertions only look at `amalit_token`.
 *
 * GitHub, Google and Apple (Option-C, a `return_to`) are driven here. Only the provider's own HTTP hosts are answered by a
 * stub of `fetch` (token exchange, user, key set; no module is replaced with vi.mock, #6153): the ID tokens are really signed
 * and really verified against the stubbed key set, and login state, callback, JWT and cookie run for real. A request to this
 * test's own server goes to the real `fetch`; a request to any other host fails the test (no call can leave the machine). The
 * email verify leg is pinned in 804-oauth-email-login.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, SignJWT, type JWK } from 'jose';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../startServerFixture.js';
import { configureGitHubSignInEnv } from '../githubSignInEnv.js';

const RETURN_TO = '/oauth/authorize?client_id=x';
const APPLE_ENV = { APPLE_CLIENT_ID: 'com.example.signin', APPLE_TEAM_ID: 'TEAMID9999', APPLE_KEY_ID: 'KEYID88888', APPLE_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
const GOOGLE_ENV = { GOOGLE_CLIENT_ID: 'test-client-id.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'test-google-secret' };


// The provider hosts the callbacks call. ID tokens are signed with one local key that the key-set URLs publish. RS256, the
// algorithm Google and Apple sign their ID tokens with, so the verifier's real algorithm path runs (F3).
const idKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ID_KID = 'kid-7679';
let idJwk: JWK;
const realFetch = globalThis.fetch;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const NO_ID_TOKEN = async (): Promise<string> => { throw new Error('the token endpoint was called before the test set an ID token'); };
let nextIdToken: () => Promise<string> = NO_ID_TOKEN;

function stubProviderHosts(): void {
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.href === 'https://github.com/login/oauth/access_token') return json({ access_token: 'synthetic-gh-token' });
    if (url.href === 'https://api.github.com/user') return json({ id: 7679001, login: 'former-cookie-gh', name: 'Former Cookie', avatar_url: '' });
    if (url.href === 'https://oauth2.googleapis.com/token' || url.href === 'https://appleid.apple.com/auth/token') {
      return json({ id_token: await nextIdToken() });
    }
    if (url.href === 'https://www.googleapis.com/oauth2/v3/certs' || url.href === 'https://appleid.apple.com/auth/keys') {
      return json({ keys: [idJwk] });
    }
    // Only this test's own server is reached for real; an unlisted host is a failure, never a call to the network (F1).
    if (url.origin === new URL(baseUrl).origin) return realFetch(input, init);
    throw new Error(`unexpected request to ${url.origin}${url.pathname}: the test stubs only the provider hosts it lists`);
  });
}

async function idToken(issuer: string, audience: string, nonce: string, claims: Record<string, unknown>): Promise<string> {
  return new SignJWT({ nonce, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: ID_KID })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(idKey.privateKey);
}

let server: Server;
let baseUrl: string;
let restoreGitHubEnv: (() => void) | undefined;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  idJwk = { ...(await exportJWK(idKey.publicKey)), kid: ID_KID, alg: 'RS256', use: 'sig' };
  restoreGitHubEnv = configureGitHubSignInEnv();
  for (const [k, v] of Object.entries({ ...APPLE_ENV, ...GOOGLE_ENV })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stubProviderHosts();
});
afterAll(async () => {
  // Each step runs even when an earlier one throws, so a failure in one never hides the real one or leaves the server open (F7).
  vi.unstubAllGlobals();
  try {
    restoreGitHubEnv?.();
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await closeServerIfStarted(server);
  }
});
beforeEach(async () => {
  nextIdToken = NO_ID_TOKEN; // no ID token carries over from an earlier test (F2)
  await cleanDb(db);
});

/** The `state` (and, for an OpenID provider, the `nonce`) the provider start route put in its redirect (an Option-C start: a `return_to`, no client_state). */
async function startState(provider: 'github' | 'google' | 'apple'): Promise<{ state: string; nonce: string | null }> {
  const res = await fetch(`${baseUrl}/auth/${provider}?return_to=${encodeURIComponent(RETURN_TO)}`, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const params = new URL(res.headers.get('location')!, baseUrl).searchParams;
  const state = params.get('state');
  expect(state, `${provider} start redirect carries a state`).toBeTruthy();
  const nonce = params.get('nonce');
  // Google and Apple must send a nonce; a missing one is a wrong assumption about the start redirect, not an empty string (F4).
  if (provider !== 'github') expect(nonce, `${provider} start redirect carries a nonce`).toBeTruthy();
  return { state: state!, nonce };
}

/** Both names are written: the current one with a value, the former one expired with the same path. */
function expectFormerExpired(res: Response): void {
  const cookies = res.headers.getSetCookie();
  // What the callback answered, so a wrong status or location names itself instead of reading "expected 200 to be 302" (F8).
  const seen = `status ${res.status}, location ${String(res.headers.get('location'))}, set-cookie names [${cookies.map((c) => c.split('=')[0]).join(', ')}]`;
  expect(res.status, seen).toBe(302);
  expect(res.headers.get('location'), seen).toBe(RETURN_TO);
  const current = cookies.find((c) => c.startsWith('amalit_token='));
  expect(current, `the callback sets amalit_token (${seen})`).toMatch(/^amalit_token=[^;]+;/);
  const former = cookies.find((c) => c.startsWith('hadron_token='));
  expect(former, `the callback expires hadron_token (${seen})`).toBeDefined();
  expect(former).toMatch(/^hadron_token=;/);
  // Expired: a date in the past, read as a date rather than a fixed string (F5).
  const expires = /Expires=([^;]+)/i.exec(former!)?.[1];
  expect(expires, 'the former cookie carries an Expires').toBeDefined();
  expect(Date.parse(expires!)).toBeLessThan(Date.now());
  // The browser only replaces a cookie with the same Domain and Path, so the expiring one must match the current one (F5).
  const attr = (cookie: string, name: string): string | null => new RegExp(`(?:^|;\\s*)${name}=([^;]*)`, 'i').exec(cookie)?.[1] ?? null;
  expect(attr(former!, 'Path')).toBe('/');
  for (const name of ['Path', 'Domain']) expect(attr(former!, name), `${name} of hadron_token matches amalit_token`).toBe(attr(current!, name));
  expect(former).toMatch(/HttpOnly/i);
}

describe('#7679 sign-in callbacks expire the former auth cookie', () => {
  it('GitHub callback', async () => {
    const { state } = await startState('github');
    const res = await fetch(`${baseUrl}/auth/github/callback?${new URLSearchParams({ code: 'c', state })}`, { redirect: 'manual' });
    expectFormerExpired(res);
  });

  it('Google callback', async () => {
    const { state, nonce } = await startState('google');
    nextIdToken = () => idToken('https://accounts.google.com', GOOGLE_ENV.GOOGLE_CLIENT_ID, nonce!, { sub: 'google-7679', email: 'former-cookie-google@example.test', email_verified: true });
    const res = await fetch(`${baseUrl}/auth/google/callback?${new URLSearchParams({ code: 'c', state })}`, { redirect: 'manual' });
    expectFormerExpired(res);
  });

  it('Apple callback', async () => {
    const { state, nonce } = await startState('apple');
    nextIdToken = () => idToken('https://appleid.apple.com', APPLE_ENV.APPLE_CLIENT_ID, nonce!, { sub: 'apple-7679', email: 'former-cookie-apple@example.test', email_verified: 'true' });
    const res = await fetch(`${baseUrl}/auth/apple/callback`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'c', state }),
    });
    expectFormerExpired(res);
  });
});
