/**
 * #7679 — the sign-in callbacks write the auth cookie through `setRenamedCookie`, which sets `amalit_token` AND expires the
 * former `hadron_token` (#4534). If a callback goes back to a bare `res.cookie`, a browser keeps an earlier account's
 * `hadron_token` beside the new one. Nothing else pins it: the provider tests stop before the cookie, and the existing
 * cookie assertions only look at `amalit_token`.
 *
 * GitHub, Google and Apple (Option-C, a `return_to`) are driven here, with only the identity-provider boundary synthetic
 * (the exchange and the ID-token verification, as in 168-oauth-signin-prompt.test.ts); login state, callback, JWT and cookie
 * run for real. The email verify leg is pinned in 804-oauth-email-login.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../startServerFixture.js';
import { configureGitHubSignInEnv } from '../githubSignInEnv.js';

const github = vi.hoisted(() => ({
  exchangeCode: vi.fn(async () => 'synthetic-provider-token'),
  fetchUser: vi.fn(async () => ({ id: 7679001, login: 'former-cookie-gh', name: 'Former Cookie', avatar_url: '' })),
  checkOrgMembership: vi.fn(async () => true),
}));
vi.mock('../../../modules/auth/auth/github.js', () => ({
  ...github,
  buildAuthUrl: (state: string) => `/synthetic/github?state=${encodeURIComponent(state)}`,
}));
// Google and Apple keep their real user lookup and URL builders: only the two calls that reach the provider are replaced.
vi.mock('../../../modules/auth/auth/google.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../modules/auth/auth/google.js')>()),
  exchangeGoogleCode: vi.fn(async () => 'synthetic-google-id-token'),
  verifyGoogleIdToken: vi.fn(async () => ({
    sub: 'google-7679', email: 'former-cookie-google@example.test', emailVerified: true, name: 'Former Cookie', picture: null, authTime: null,
  })),
}));
vi.mock('../../../modules/auth/auth/apple.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../modules/auth/auth/apple.js')>()),
  exchangeAppleCode: vi.fn(async () => 'synthetic-apple-id-token'),
  verifyAppleIdToken: vi.fn(async () => ({
    sub: 'apple-7679', email: 'former-cookie-apple@example.test', emailVerified: true, isPrivateEmail: false,
  })),
}));

const RETURN_TO = '/oauth/authorize?client_id=x';
const APPLE_ENV = { APPLE_CLIENT_ID: 'com.example.signin', APPLE_TEAM_ID: 'TEAMID9999', APPLE_KEY_ID: 'KEYID88888', APPLE_PRIVATE_KEY: 'test-only-placeholder-pem' };
const GOOGLE_ENV = { GOOGLE_CLIENT_ID: 'test-client-id.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'test-google-secret' };

let server: Server;
let baseUrl: string;
let restoreGitHubEnv: () => void;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  restoreGitHubEnv = configureGitHubSignInEnv();
  for (const [k, v] of Object.entries({ ...APPLE_ENV, ...GOOGLE_ENV })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  restoreGitHubEnv();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await closeServerIfStarted(server);
});
beforeEach(async () => {
  await cleanDb(db);
});

/** The `state` the provider start route put in its redirect (an Option-C start: a `return_to`, no client_state). */
async function startState(provider: 'github' | 'google' | 'apple'): Promise<string> {
  const res = await fetch(`${baseUrl}/auth/${provider}?return_to=${encodeURIComponent(RETURN_TO)}`, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const state = new URL(res.headers.get('location')!, baseUrl).searchParams.get('state');
  expect(state, `${provider} start redirect carries a state`).toBeTruthy();
  return state!;
}

/** Both names are written: the current one with a value, the former one expired with the same path. */
function expectFormerExpired(res: Response): void {
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe(RETURN_TO);
  const cookies = res.headers.getSetCookie();
  const current = cookies.find((c) => c.startsWith('amalit_token='));
  expect(current, 'the callback sets amalit_token').toMatch(/^amalit_token=[^;]+;/);
  const former = cookies.find((c) => c.startsWith('hadron_token='));
  expect(former, 'the callback expires hadron_token').toBeDefined();
  expect(former).toMatch(/^hadron_token=;/);
  expect(former).toMatch(/Expires=Thu, 01 Jan 1970/);
  expect(former).toMatch(/Path=\//);
  expect(former).toMatch(/HttpOnly/i);
}

describe('#7679 sign-in callbacks expire the former auth cookie', () => {
  it('GitHub callback', async () => {
    const state = await startState('github');
    const res = await fetch(`${baseUrl}/auth/github/callback?${new URLSearchParams({ code: 'c', state })}`, { redirect: 'manual' });
    expectFormerExpired(res);
  });

  it('Google callback', async () => {
    const state = await startState('google');
    const res = await fetch(`${baseUrl}/auth/google/callback?${new URLSearchParams({ code: 'c', state })}`, { redirect: 'manual' });
    expectFormerExpired(res);
  });

  it('Apple callback', async () => {
    const state = await startState('apple');
    const res = await fetch(`${baseUrl}/auth/apple/callback`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'c', state }),
    });
    expectFormerExpired(res);
  });
});
