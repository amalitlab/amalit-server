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
const { AUTH_COOKIE_NAME } = await import('../../modules/auth/auth/cookieName.js');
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
  mark = 'registry';
  await joinFake();
  resetSignInGateLogForTests();
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
  vi.stubEnv('FRONTEND_URL', PORTAL);
});
afterEach(() => { leaveFake(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** amalit-server#9738: the doors run once per mark, the registry's and this server's own (`users.local_suspended_at`). */
type Mark = 'registry' | 'local';
const MARKS: Mark[] = ['registry', 'local'];
let mark: Mark = 'registry';
const setLocal = (at: Date | null) => db.user.updateMany({ where: { identityId: ID }, data: { localSuspendedAt: at } });
const suspend = () => (mark === 'local' ? setLocal(new Date()) : applyChanges(db, [{ seq: 1, id: ID, change: 'suspended' }]));
const lift = () => (mark === 'local' ? setLocal(null) : applyChanges(db, [{ seq: 2, id: ID, change: 'lifted' }]));
/** The session cookie a response sets (a cookie that clears it, `name=;`, is not one). */
const sessionCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith(`${AUTH_COOKIE_NAME}=`) && !c.startsWith(`${AUTH_COOKIE_NAME}=;`));

const HTML_ENTITIES: Record<string, string> = { '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' };
/** The hidden inputs of a form page, each value as the browser would submit it (`&amp;` is `&`, and so on). */
function hiddenFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const tag of html.matchAll(/<input\b[^>]*>/g)) {
    const attrs = Object.fromEntries([...tag[0].matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (attrs.type === 'hidden' && attrs.name !== undefined) out[attrs.name] = (attrs.value ?? '').replace(/&(?:quot|#39|lt|gt|amp);/g, (e) => HTML_ENTITIES[e]!);
  }
  return out;
}
/** One hidden field of a page; a page that lacks it fails the test by naming the field and what the page does carry. */
function getHiddenField(html: string, name: string): string {
  const fields = hiddenFields(html);
  const value = fields[name];
  if (value === undefined) throw new Error(`the page has no hidden field "${name}"; its hidden fields: ${Object.keys(fields).join(', ') || '(none)'}`);
  return value;
}
/** The CSRF cookie a form page sets, as the `name=value` pair to send back. */
function csrfCookie(res: Response): string {
  const pair = (res.headers.get('set-cookie') ?? '').match(/_amalit_csrf=[^;]+/);
  if (!pair) throw new Error('the page set no _amalit_csrf cookie');
  return pair[0];
}

/**
 * What a door answers a refusal with, and what it would have issued. The two provider callbacks answer a browser navigation with
 * the login-error page and log the reason `account_suspended` (`failLoginCallback`); the page is the same for every failure, so the
 * log line is the only place the reason is, and the spy that reads it is required there. Every other door answers
 * `{ code: 'ACCOUNT_SUSPENDED' }`. `issues` names the door's own artifact: a hand-off code row, or the session cookie.
 */
type Refusal = { issues: 'handoff' | 'cookie' } & ({ as: 'json' } | { as: 'page'; logged: ReturnType<typeof vi.spyOn> });

/** A refusal that issued nothing: 403 for the suspension (not a failure earlier in the walk), and none of the door's artifact. */
async function expectRefusedWithNothingIssued(res: Response, door: Refusal) {
  expect(res.status).toBe(403);
  if (door.as === 'json') expect(await res.json()).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
  else {
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text(), 'the login-error page').toContain("Sign-in didn&#39;t complete");
    expect(door.logged.mock.calls.flat().join('\n')).toContain('login callback failed: account_suspended');
  }
  expect(sessionCookie(res)).toBeUndefined();
  expect(res.headers.get('location')).toBeNull();
  // The count is the door's own artifact only for the doors that hand a code over; the cookie door issues the cookie, checked above.
  if (door.issues === 'handoff') expect(await db.authHandoffCode.count()).toBe(0);
}

/** The control: the same door, flag lifted, lets the person in (a hand-off code, or the session cookie for the cookie doors). */
function expectSignedIn(res: Response, how: 'handoff' | 'cookie') {
  expect(res.status).toBeGreaterThanOrEqual(300);
  expect(res.status).toBeLessThan(400);
  if (how === 'handoff') expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBeTruthy();
  else expect(sessionCookie(res)).toBeDefined();
}

/**
 * Layers `answer` over whatever `fetch` is now (the registry's fake); an `undefined` answer goes on to the layer below. Nothing here
 * puts it back: `leaveFake()` in `afterEach` does, by restoring the real `fetch` the fake replaced.
 */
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
let signingKey: Promise<{ privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey']; jwk: JWK }> | undefined;
const getSigningKey = () => (signingKey ??= generateKeyPair('RS256').then(async ({ publicKey, privateKey }) => ({
  privateKey,
  jwk: { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' } as JWK,
})));

/** A provider's ID-token walk: start (for the state and the nonce the server minted), then the callback the provider would send. */
async function providerSignIn(opts: {
  provider: 'google' | 'apple';
  sub: string;
  aud: string;
  iss: string;
  tokenUrl: string;
  jwksUrl: string;
}): Promise<Response> {
  const { privateKey, jwk } = await getSigningKey();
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

describe.each(MARKS)('#9624 (%s mark): a flagged account is refused at each sign-in door that only had a count pin', (m) => {
  beforeEach(() => { mark = m; });
  const PROVIDERS = [
    {
      name: 'Google', provider: 'google', column: 'googleId', sub: GOOGLE_SUB, aud: GOOGLE_AUD, iss: 'https://accounts.google.com',
      tokenUrl: 'https://oauth2.googleapis.com/token', jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
      env: () => ({ GOOGLE_CLIENT_ID: GOOGLE_AUD, GOOGLE_CLIENT_SECRET: 'google-secret' }),
    },
    {
      name: 'Apple', provider: 'apple', column: 'appleId', sub: APPLE_SUB, aud: APPLE_AUD, iss: 'https://appleid.apple.com',
      tokenUrl: 'https://appleid.apple.com/auth/token', jwksUrl: 'https://appleid.apple.com/auth/keys',
      env: () => ({
        APPLE_CLIENT_ID: APPLE_AUD, APPLE_TEAM_ID: 'TEAM9624XX', APPLE_KEY_ID: 'KEY9624XXX',
        APPLE_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }),
    },
  ] as const;

  it.each(PROVIDERS)('the $name callback', async ({ name: _name, env, column, ...walkOptions }) => {
    for (const [key, value] of Object.entries(env())) vi.stubEnv(key, value);
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { [column]: walkOptions.sub } });
    const walk = () => providerSignIn(walkOptions);

    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await suspend();
    await expectRefusedWithNothingIssued(await walk(), { issues: 'handoff', as: 'page', logged });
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
      expect(getHiddenField(html, '_csrf'), 'the page carries its CSRF token').toBeTruthy();
      return fetch(`${base}/auth/email/code`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: csrfCookie(page) },
        body: new URLSearchParams({ ...hiddenFields(html), email: DEMO_EMAIL, code: DEMO_CODE }).toString(),
      });
    };

    await suspend();
    await expectRefusedWithNothingIssued(await submit(), { issues: 'handoff', as: 'json' });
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
      return fetch(`${base}/oauth/authorize/email/code`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: csrfCookie(entry) },
        body: new URLSearchParams({ _csrf: getHiddenField(html, '_csrf'), return_to: getHiddenField(html, 'return_to'), email: DEMO_EMAIL, code: DEMO_CODE }).toString(),
      });
    };

    await suspend();
    await expectRefusedWithNothingIssued(await submit(), { issues: 'cookie', as: 'json' });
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
    await expectRefusedWithNothingIssued(await walk(), { issues: 'handoff', as: 'json' });
    await lift();
    expectSignedIn(await walk(), 'handoff');
  });
});

describe('#9624 the page helpers', () => {
  const page = '<form><input type="hidden" name="a" value="x&amp;y=1&quot;z"><input type="text" name="b" value="no"><input name="c" type="hidden" value=""></form>';
  it('getHiddenField gives a value as the browser would submit it, and an empty one as empty', () => {
    expect(getHiddenField(page, 'a')).toBe('x&y=1"z');
    expect(getHiddenField(page, 'c')).toBe('');
  });
  it('getHiddenField names the missing field and the hidden fields the page does have (a text input is not one)', () => {
    expect(() => getHiddenField(page, 'b')).toThrow('the page has no hidden field "b"; its hidden fields: a, c');
  });
});
