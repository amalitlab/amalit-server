/**
 * amalit-server#9624 (follow-up of #8929 / #9457): one end-to-end pin for each sign-in door that `signInGate.test.ts` only counts
 * gate calls for. The real app over HTTP, the registry's fake behind it, the suspension arriving through `applyChanges` as in service.
 *
 * Each door is walked to the point where the person is proven (Google's and Apple's callbacks with a signed ID token, the two demo
 * code doors with the demo code and, where the door has one, its CSRF token, `devLogin` with its dev gates open). For each:
 *   - the account is flagged: 403 `ACCOUNT_SUSPENDED`, no session cookie, no redirect, and no hand-off code row is written;
 *   - control, so the test fails for the gate and not for anything before it: the same walk with the flag lifted signs in.
 * Removing the gate call at a door turns that door's test red (the mutant run is in the pull request).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';

const { db } = await import('../../shared/integrations/db/client.js');
const { applyChanges } = await import('../../modules/fed/lib/applyChange.js');
const { resetSignInGateLogForTests } = await import('../../modules/auth/lib/registry/signInGate.js');
const { joinFake, leaveFake, userWithIdentity } = await import('../../modules/fed/test/registryFixture.js');
const { closeServerIfStarted, createServerOnCleanDb } = await import('./startServerFixture.js');

let server: Server;
let base: string;

const ID = 'ab'.repeat(16);
const EMAIL = 'suspendme@example.test';
const PORTAL = 'https://portal.example.test';
const DEMO_EMAIL = 'review-demo@example.test';
const DEMO_CODE = '424242424242';
const CLIENT_STATE = 'a'.repeat(64);

const GOOGLE_AUD = 'pins-9624.apps.googleusercontent.com';
const APPLE_AUD = 'com.example.pins9624';
const GOOGLE_SUB = 'google-sub-9624';
const APPLE_SUB = 'apple-sub-9624';

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });
beforeEach(async () => {
  await joinFake();
  resetSignInGateLogForTests();
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
  vi.stubEnv('FRONTEND_URL', PORTAL);
});
afterEach(() => { leaveFake(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const suspend = () => applyChanges(db, [{ seq: 1, id: ID, change: 'suspended' }]);
const lift = () => applyChanges(db, [{ seq: 2, id: ID, change: 'lifted' }]);
const sessionCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('amalit_token=') && !c.startsWith('amalit_token=;'));

/**
 * A refusal that issued nothing: 403, no session cookie, no redirect, no hand-off code row. The two provider callbacks answer a
 * browser navigation with the login-error page and log the reason `account_suspended` (`failLoginCallback`); every other door
 * answers `{ code: 'ACCOUNT_SUSPENDED' }`. Either way the 403 is the suspension's, not a failure earlier in the walk.
 */
async function expectRefusedWithNothingIssued(res: Response, as: 'json' | 'page' = 'json', logged?: ReturnType<typeof vi.spyOn>) {
  expect(res.status).toBe(403);
  if (as === 'json') expect(await res.json()).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
  else {
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(logged!.mock.calls.flat().join('\n')).toContain('login callback failed: account_suspended');
  }
  expect(sessionCookie(res)).toBeUndefined();
  expect(res.headers.get('location')).toBeNull();
  expect(await db.authHandoffCode.count()).toBe(0);
}

/** The control: the same door, flag lifted, lets the person in (a hand-off code, or the session cookie for the cookie doors). */
function expectSignedIn(res: Response, how: 'handoff' | 'cookie') {
  expect(res.status).toBeGreaterThanOrEqual(300);
  expect(res.status).toBeLessThan(400);
  if (how === 'handoff') expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBeTruthy();
  else expect(sessionCookie(res)).toBeDefined();
}

/** Layers `answer` over whatever `fetch` is now (the registry's fake); an `undefined` answer goes on to the layer below. */
function stubFetch(answer: (url: string, init?: RequestInit) => Response | undefined) {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return answer(url, init) ?? inner(input, init);
  }) as typeof fetch;
}

/**
 * One key for the whole file: jose caches a provider's key set in the process once it has fetched it, so a second walk that
 * signed with a new key would fail verification for a reason that has nothing to do with the gate.
 */
const signingKey = generateKeyPair('RS256').then(async ({ publicKey, privateKey }) => ({
  privateKey,
  jwk: { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' } as JWK,
}));

/** A provider's ID-token walk: start (for the state and the nonce the server minted), then the callback the provider would send. */
async function providerSignIn(opts: {
  provider: 'google' | 'apple';
  sub: string;
  aud: string;
  iss: string;
  tokenUrl: string;
  jwksUrl: string;
}): Promise<Response> {
  const { privateKey, jwk } = await signingKey;
  const start = await fetch(`${base}/auth/${opts.provider}?client_state=${CLIENT_STATE}`, { redirect: 'manual' });
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get('location')!);
  const state = authorize.searchParams.get('state')!;
  const idToken = await new SignJWT({ nonce: authorize.searchParams.get('nonce')!, email: EMAIL, email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss).setAudience(opts.aud).setSubject(opts.sub)
    .setIssuedAt().setExpirationTime('5m')
    .sign(privateKey);
  stubFetch((url) => {
    if (url === opts.tokenUrl) return Response.json({ id_token: idToken });
    if (url === opts.jwksUrl) return Response.json({ keys: [jwk] });
    return undefined;
  });
  return opts.provider === 'google'
    ? fetch(`${base}/auth/google/callback?code=c&state=${state}`, { redirect: 'manual' })
    : fetch(`${base}/auth/apple/callback`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'c', state }).toString(),
    });
}

describe('#9624: a flagged account is refused at each sign-in door that only had a count pin', () => {
  it('the Google callback', async () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', GOOGLE_AUD);
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-secret');
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { googleId: GOOGLE_SUB } });
    const walk = () => providerSignIn({
      provider: 'google', sub: GOOGLE_SUB, aud: GOOGLE_AUD, iss: 'https://accounts.google.com',
      tokenUrl: 'https://oauth2.googleapis.com/token', jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
    });

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await suspend();
    await expectRefusedWithNothingIssued(await walk(), 'page', logged);
    await lift();
    expectSignedIn(await walk(), 'handoff');
  });

  it('the Apple callback', async () => {
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    vi.stubEnv('APPLE_CLIENT_ID', APPLE_AUD);
    vi.stubEnv('APPLE_TEAM_ID', 'TEAM9624XX');
    vi.stubEnv('APPLE_KEY_ID', 'KEY9624XXX');
    vi.stubEnv('APPLE_PRIVATE_KEY', pem);
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { appleId: APPLE_SUB } });
    const walk = () => providerSignIn({
      provider: 'apple', sub: APPLE_SUB, aud: APPLE_AUD, iss: 'https://appleid.apple.com',
      tokenUrl: 'https://appleid.apple.com/auth/token', jwksUrl: 'https://appleid.apple.com/auth/keys',
    });

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await suspend();
    await expectRefusedWithNothingIssued(await walk(), 'page', logged);
    await lift();
    expectSignedIn(await walk(), 'handoff');
  });

  it('the portal demo code door: POST /auth/email/code, with its CSRF token', async () => {
    vi.stubEnv('REVIEW_DEMO_EMAIL', DEMO_EMAIL);
    vi.stubEnv('REVIEW_DEMO_CODE', DEMO_CODE);
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: DEMO_EMAIL } });
    const submit = async () => {
      const page = await fetch(`${base}/auth/email/code?${new URLSearchParams({ client_state: CLIENT_STATE, redirect: '/' })}`, { redirect: 'manual' });
      expect(page.status).toBe(200);
      const html = await page.text();
      const fields = Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      expect(fields._csrf, 'the page carries its CSRF token').toBeTruthy();
      const cookie = (page.headers.get('set-cookie') ?? '').match(/_amalit_csrf=[^;]+/)![0];
      return fetch(`${base}/auth/email/code`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
        body: new URLSearchParams({ ...fields, email: DEMO_EMAIL, code: DEMO_CODE }).toString(),
      });
    };

    await suspend();
    await expectRefusedWithNothingIssued(await submit());
    await lift();
    expectSignedIn(await submit(), 'handoff');
  });

  it('the App Review code door: POST /oauth/authorize/email/code, with its CSRF token', async () => {
    vi.stubEnv('REVIEW_DEMO_EMAIL', DEMO_EMAIL);
    vi.stubEnv('REVIEW_DEMO_CODE', DEMO_CODE);
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: DEMO_EMAIL } });
    const redirectUri = 'com.example.pins9624://oauth/callback';
    const clientId = `dcr_${'9'.repeat(32)}`;
    await db.oAuthClient.create({ data: { clientId, clientName: 'Pins 9624', redirectUris: [redirectUri] } });
    const query = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256', resource: 'https://hadron.example/mcp', state: 's', login_provider: 'email',
    });
    const submit = async () => {
      // The entry page and its demo-address answer give the code page, whose form holds the CSRF token and the return_to.
      const entry = await fetch(`${base}/oauth/authorize?${query}`, { redirect: 'manual' });
      expect(entry.status).toBe(200);
      const html = await entry.text();
      const csrf = html.match(/name="_csrf"\s+value="([^"]+)"/)![1];
      const returnTo = html.match(/name="return_to"\s+value="([^"]+)"/)![1].replace(/&amp;/g, '&');
      const cookie = (entry.headers.get('set-cookie') ?? '').match(/_amalit_csrf=[^;]+/)![0];
      return fetch(`${base}/oauth/authorize/email/code`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
        body: new URLSearchParams({ _csrf: csrf, return_to: returnTo, email: DEMO_EMAIL, code: DEMO_CODE }).toString(),
      });
    };

    await suspend();
    await expectRefusedWithNothingIssued(await submit());
    await lift();
    expectSignedIn(await submit(), 'cookie');
  });

  it('devLogin: GET /auth/dev/login with its gates open', async () => {
    vi.stubEnv('DEV_LOGIN_ENABLED', 'true');
    vi.stubEnv('NODE_ENV', 'development');
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL } });
    const walk = () => fetch(`${base}/auth/dev/login?${new URLSearchParams({ email: EMAIL })}`, { redirect: 'manual' });

    await suspend();
    await expectRefusedWithNothingIssued(await walk());
    await lift();
    expectSignedIn(await walk(), 'handoff');
  });
});

