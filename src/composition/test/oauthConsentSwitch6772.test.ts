/**
 * hadron-server#6772 — "Not you? Switch account" on the OAuth consent page (the contract in the issue body, sections
 * 1 to 6; gate AT0.14857). Pins 1 to 9 of section 6, over real HTTP against the assembled server.
 *
 * - The consent page carries a small second form that POSTs to `/oauth/authorize/switch`, CSRF-protected like the
 *   consent POST, with the whole authorize query. The endpoint re-validates the query as a fresh GET does, clears only
 *   `amalit_token`, and answers with the sign-in choice page: every configured provider and email, even when the
 *   request names a provider or is for `/mcp`. The GitHub and Google links ask the provider for its account picker
 *   (`prompt=select_account` on the provider's URL); a first visit does not.
 * - Each link returns to the authorize URL rebuilt from the validated values, with no switch marker.
 * - A stale consent or switch form is refused with no code (the #1716 behaviour); the 403 page offers a "start
 *   again" link only when the form's values re-validate.
 *
 * In `src/composition/test/` because it drives the assembled server (a test of `auth` may not import the
 * composition, #6867).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseHTML } from 'linkedom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { configureSignInProviders } from '../../modules/auth/test/signInProviderEnv.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;

const REDIRECT = 'https://client6772.example.com/callback';
const OTHER_RESOURCE = 'https://api.example.test/other';
const clientId = `dcr_${'6'.repeat(32)}`;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId, clientName: 'Client 6772', redirectUris: [REDIRECT] } });
  // GitHub, Google and Apple configured: the choice page offers each, and the first visit bounces to GitHub.
  configureSignInProviders(['github', 'google', 'apple']);
});
afterEach(() => { vi.unstubAllEnvs(); });

const mkUser = async (handle: string, email: string | null = `${handle}@example.com`) =>
  (await db.user.create({ data: { id: generateId(), handle, email, roles: ['READER'] } })).id;
const cookieOf = async (userId: string, extra: Record<string, unknown> = {}) =>
  `amalit_token=${await signJwt({ sub: userId, roles: [], ...extra })}`;
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

type Query = Record<string, string>;
const baseQuery = (over: Query = {}): Query => ({
  response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: 'a'.repeat(43),
  code_challenge_method: 'S256', resource: OTHER_RESOURCE, scope: 'mcp', state: 'state-6772', ...over,
});
const authorizePath = (q: Query) => `/oauth/authorize?${new URLSearchParams(q)}`;
const get = (path: string, cookie?: string) =>
  fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });

const formFields = (html: string, selector: string): Record<string, string> | null => {
  const form = parseHTML(html).document.querySelector(selector);
  if (!form) return null;
  const fields: Record<string, string> = {};
  for (const input of form.querySelectorAll('input[type="hidden"]')) fields[input.getAttribute('name')!] = input.getAttribute('value') ?? '';
  return fields;
};
const csrfCookieOf = (res: Response) =>
  res.headers.getSetCookie().map((c) => c.match(/^_amalit_csrf=([^;]+)/)?.[1]).find(Boolean);

/** The consent page for `cookie`: its decision form, its switch form and the CSRF cookie it set. */
async function consent(q: Query, cookie: string) {
  const res = await get(authorizePath(q), cookie);
  const html = await res.text();
  return {
    res, html, csrf: csrfCookieOf(res),
    decision: formFields(html, 'form[action="/oauth/authorize"]'),
    switchForm: formFields(html, 'form[action="/oauth/authorize/switch"]'),
  };
}
const post = (path: string, fields: Record<string, string>, cookie: string) => fetch(`${base}${path}`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
  body: new URLSearchParams(fields).toString(),
});

/** Open consent as `cookie` and press "Switch account". Throws when the page has no switch form. */
async function switchFrom(q: Query, cookie: string) {
  const page = await consent(q, cookie);
  expect(page.res.status).toBe(200);
  if (!page.switchForm) throw new Error('the consent page has no switch form (form action="/oauth/authorize/switch")');
  const res = await post('/oauth/authorize/switch', page.switchForm, `${cookie}; _amalit_csrf=${page.csrf}`);
  return { page, res, html: await res.text() };
}

const htmlDecode = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** The choice page's links: text and decoded href. */
const choiceLinks = (html: string) =>
  [...parseHTML(html).document.querySelectorAll('#switch-choices a')].map((a) => ({
    text: a.textContent!.trim(), href: htmlDecode(a.getAttribute('href') ?? ''),
  }));
const linkTo = (html: string, prefix: string) => {
  const link = choiceLinks(html).find((l) => l.href.startsWith(prefix));
  if (!link) throw new Error(`the choice page has no link to ${prefix}: ${JSON.stringify(choiceLinks(html))}`);
  return new URL(link.href, 'http://placeholder.invalid');
};
/** The authorize URL a provider link returns to (its `return_to`). */
const returnToOf = (html: string, provider = 'github') => linkTo(html, `/auth/${provider}?`).searchParams.get('return_to')!;

describe('#6772 switch account on the OAuth consent page', () => {
  it('pin 1: the account named on consent is the account that receives the grant, across a switch (XSS-style name escaped)', async () => {
    const xss = await mkUser('<img src=x onerror=alert(6772)>', '"><script>alert(6772)</script>@example.com');
    const b = await mkUser('bee-6772');
    const before = await switchFrom(baseQuery(), await cookieOf(xss));
    expect(before.page.html).toContain('&lt;img src=x onerror=alert(6772)&gt;');
    expect(before.page.html).not.toContain('<img src=x');
    expect(before.page.html).not.toContain('<script>alert(6772)');
    expect(before.res.status).toBe(200);
    const cookieB = await cookieOf(b);
    const again = await consent(Object.fromEntries(new URLSearchParams(returnToOf(before.html).split('?')[1])), cookieB);
    expect(again.html).toContain('Signed in as <strong>@bee-6772 (bee-6772@example.com)</strong>');
    expect(again.html).not.toContain('onerror=alert(6772)');
    const approved = await post('/oauth/authorize', { ...again.decision!, decision: 'approve' }, `${cookieB}; _amalit_csrf=${again.csrf}`);
    expect(approved.status).toBe(302);
    const codes = await db.authCode.findMany();
    expect(codes.map((c) => c.userId)).toEqual([b]);
  });

  it('pin 2: an impersonation token and a deleted user never reach consent, before and after a switch', async () => {
    const a = await mkUser('pin2-a-6772');
    const switched = await switchFrom(baseQuery(), await cookieOf(a));
    const target = await mkUser('pin2-target-6772');
    const gone = await mkUser('pin2-gone-6772');
    const impCookie = await cookieOf(target, { imp: { sid: 'support-6772', act: 'support-actor', org: 'support-org' } });
    const goneCookie = await cookieOf(gone);
    await db.user.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    for (const path of [authorizePath(baseQuery()), returnToOf(switched.html)]) {
      for (const cookie of [impCookie, goneCookie]) {
        const res = await get(path, cookie);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toMatch(/^\/auth\/github\?return_to=/);
      }
    }
    expect(await db.authCode.count()).toBe(0);
  });

  it('pin 3: the switch clears amalit_token and nothing else; it refuses without CSRF, refuses GET, and an invalid query signs nobody out', async () => {
    const cookie = await cookieOf(await mkUser('pin3-6772'));
    const { page, res } = await switchFrom(baseQuery(), cookie);
    expect(res.status).toBe(200);
    const set = res.headers.getSetCookie();
    // #4534: and the cookie's former name, so it cannot answer once the current one is gone.
    expect(set.map((c) => c.split('=')[0])).toEqual(['amalit_token', 'hadron_token']);
    expect(set[0]).toMatch(/^amalit_token=;/);
    expect(set[0]).toMatch(/Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
    expect(set[0]).toMatch(/Path=\/(;|$)/);
    expect(set[0]).toMatch(/HttpOnly/);
    expect(set[0]).toMatch(/SameSite=Lax/);
    expect(set[0]).not.toMatch(/Domain=/);

    // No CSRF token: refused, nothing cleared.
    const noCsrf = await post('/oauth/authorize/switch', { ...page.switchForm!, _csrf: '' }, `${cookie}; _amalit_csrf=${page.csrf}`);
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.headers.getSetCookie().filter((c) => c.startsWith('amalit_token='))).toEqual([]);
    // A GET switch link is refused by design, and clears nothing.
    const viaGet = await get(`/oauth/authorize/switch?${new URLSearchParams(page.switchForm!)}`, cookie);
    expect([404, 405]).toContain(viaGet.status);
    expect(viaGet.headers.getSetCookie().filter((c) => c.startsWith('amalit_token='))).toEqual([]);
    // An invalid query (each in turn) is refused as a fresh GET refuses it, and signs nobody out.
    const fresh = await consent(baseQuery(), cookie);
    const withCsrf = `${cookie}; _amalit_csrf=${fresh.csrf}`;
    const invalid: Query[] = [{ client_id: `dcr_${'0'.repeat(32)}` }, { redirect_uri: 'https://evil.example/cb' }, { code_challenge_method: 'plain' },
      { response_type: 'token' }, { code_challenge: 'short' }, { resource: '' }, { scope: 'mcp nope' }, { login_provider: 'myspace' },
      { code_delivery: 'junk' }, { state: 'x'.repeat(4097) }];
    for (const bad of invalid) {
      const refused = await post('/oauth/authorize/switch', { ...fresh.switchForm!, ...bad }, withCsrf);
      expect(refused.status, JSON.stringify(bad)).not.toBe(200);
      expect(refused.headers.getSetCookie().filter((c) => c.startsWith('amalit_token=')), JSON.stringify(bad)).toEqual([]);
    }
  });

  it('pin 3 (Edgar F1 on #7508): in production the cleared cookie carries Secure, as it was set', async () => {
    const cookie = await cookieOf(await mkUser('pin3-prod-6772'));
    vi.stubEnv('NODE_ENV', 'production');
    const { res } = await switchFrom(baseQuery(), cookie);
    expect(res.status).toBe(200);
    const cleared = res.headers.getSetCookie().filter((c) => c.startsWith('amalit_token='));
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatch(/; Secure(;|$)/);
    // #7540 item 5: production changes only the Secure flag; the path and the host-only scope are what they were.
    expect(cleared[0]).toMatch(/Path=\/(;|$)/);
    expect(cleared[0]).not.toMatch(/Domain=/);
  });

  it('pin 6 (Edgar F2 on #7508): an error that is not the CSRF refusal passes on unchanged, never the start-again page', async () => {
    const cookie = await cookieOf(await mkUser('pin6-err-6772'));
    const page = await consent(baseQuery(), cookie);
    for (const path of ['/oauth/authorize', '/oauth/authorize/switch']) {
      // A charset express.urlencoded refuses (415) before the CSRF check runs.
      const res = await fetch(`${base}${path}`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=koi8-r', cookie: `${cookie}; _amalit_csrf=${page.csrf}` },
        body: new URLSearchParams(page.switchForm!).toString(),
      });
      expect(res.status, path).toBe(415);
      expect(await res.text(), path).not.toContain('This page is out of date');
      expect(res.headers.getSetCookie().filter((c) => c.startsWith('amalit_token=')), path).toEqual([]);
    }
  });

  it('pin 4: every parameter, the state and the PKCE challenge reach the second consent page unchanged; the code redeems with the original verifier', async () => {
    const { verifier, challenge } = pkce();
    const q = baseQuery({ code_challenge: challenge, scope: 'account', state: 'st+/=&?#%20 ü 6772', login_provider: 'github' });
    const b = await mkUser('pin4-b-6772');
    const { html } = await switchFrom(q, await cookieOf(await mkUser('pin4-a-6772')));
    const back = returnToOf(html);
    expect(back.startsWith('/oauth/authorize?')).toBe(true);
    expect(Object.fromEntries(new URLSearchParams(back.split('?')[1]))).toEqual(q);
    const cookieB = await cookieOf(b);
    const again = await consent(Object.fromEntries(new URLSearchParams(back.split('?')[1])), cookieB);
    expect(again.res.status).toBe(200);
    expect(again.decision).toMatchObject({ client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource: OTHER_RESOURCE, scope: 'account', state: q.state });
    const approved = await post('/oauth/authorize', { ...again.decision!, decision: 'approve' }, `${cookieB}; _amalit_csrf=${again.csrf}`);
    expect(approved.status).toBe(302);
    const loc = new URL(approved.headers.get('location')!);
    expect(loc.searchParams.get('state')).toBe(q.state);
    const token = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code')!, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, resource: OTHER_RESOURCE }).toString(),
    });
    expect(token.status).toBe(200);
    expect((await db.userApiKey.findMany({ where: { revokedAt: null } })).map((k) => k.userId)).toEqual([b]);
  });

  it('pin 5: after a switch consent is shown again, no code is issued without the POST, and Deny still answers access_denied with state', async () => {
    const { html } = await switchFrom(baseQuery(), await cookieOf(await mkUser('pin5-a-6772')));
    const cookieB = await cookieOf(await mkUser('pin5-b-6772'));
    const again = await consent(Object.fromEntries(new URLSearchParams(returnToOf(html).split('?')[1])), cookieB);
    expect(again.res.status).toBe(200);
    expect(again.res.headers.get('location')).toBeNull();
    expect(again.html).toContain('Signed in as <strong>@pin5-b-6772');
    expect(await db.authCode.count()).toBe(0);
    const denied = await post('/oauth/authorize', { ...again.decision!, decision: 'deny' }, `${cookieB}; _amalit_csrf=${again.csrf}`);
    expect(denied.status).toBe(302);
    const loc = new URL(denied.headers.get('location')!);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('state')).toBe('state-6772');
    expect(await db.authCode.count()).toBe(0);
  });

  it('pin 6: a stale form, a back-button form and a second tab are refused with no code; the refusal offers to start again; the page is no-store', async () => {
    const cookieA = await cookieOf(await mkUser('pin6-a-6772'));
    const cookieB = await cookieOf(await mkUser('pin6-b-6772'));
    const tab1 = await consent(baseQuery(), cookieA);
    expect(tab1.res.headers.get('cache-control')).toBe('no-store');
    const tab2 = await switchFrom(baseQuery(), cookieA);
    // Back button straight after the switch: the browser holds no amalit_token now.
    const signedOut = await post('/oauth/authorize', { ...tab1.decision!, decision: 'approve' }, `_amalit_csrf=${tab1.csrf}`);
    // The other tab, after signing in as B: its form is for A.
    const otherTab = await post('/oauth/authorize', { ...tab1.decision!, decision: 'approve' }, `${cookieB}; _amalit_csrf=${tab1.csrf}`);
    // A switch form from the stale page, as B.
    const staleSwitch = await post('/oauth/authorize/switch', tab2.page.switchForm!, `${cookieB}; _amalit_csrf=${tab2.page.csrf}`);
    for (const res of [signedOut, otherTab, staleSwitch]) {
      expect(res.status).toBe(403);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.getSetCookie().filter((c) => c.startsWith('amalit_token='))).toEqual([]);
      const link = parseHTML(await res.text()).document.querySelector('a#start-again');
      expect(link?.getAttribute('href')).toBe(authorizePath(baseQuery()));
    }
    expect(await db.authCode.count()).toBe(0);
    // A stale form whose values do not validate gets no link.
    const tampered = await post('/oauth/authorize', { ...tab1.decision!, decision: 'approve', redirect_uri: 'https://evil.example/cb' }, `${cookieB}; _amalit_csrf=${tab1.csrf}`);
    expect(tampered.status).toBe(403);
    const tamperedHtml = await tampered.text();
    expect(parseHTML(tamperedHtml).document.querySelector('a#start-again')).toBeNull();
    expect(tamperedHtml).not.toContain('evil.example');
    // Uma's UX seat: without a link the page still names a next step, and with one it does not need to.
    expect(parseHTML(tamperedHtml).document.querySelector('#start-again-from-app')?.textContent).toMatch(/start the sign-in again/);
  });

  it('UX (#7508 UX seat): the control sits on the "Signed in as" line, submits the switch form, and has a dark-mode colour pair', async () => {
    const { html } = await consent(baseQuery(), await cookieOf(await mkUser('ux-6772')));
    const doc = parseHTML(html).document;
    const button = doc.querySelector('#signed-in-as button.switch');
    expect(button?.textContent).toBe('Switch account');
    expect(button?.getAttribute('form')).toBe('switch-account');
    expect(doc.querySelector('#signed-in-as')?.textContent).toContain('Not you?');
    expect(doc.querySelector('form#switch-account')?.getAttribute('action')).toBe('/oauth/authorize/switch');
    expect(html).toMatch(/--link: #0a66ff;/);
    expect(html).toMatch(/prefers-color-scheme: dark[\s\S]*--link: #6ea8ff;/);
    expect(html).toMatch(/button\.switch \{[^}]*padding: 0\.25rem 0;[^}]*color: var\(--link\)/);
  });

  it("pin 7: another browser's session and the account's keys still work after the switch", async () => {
    const a = await mkUser('pin7-a-6772');
    const { verifier, challenge } = pkce();
    const q = baseQuery({ code_challenge: challenge, scope: 'account' });
    const browser1 = await cookieOf(a);
    const browser2 = await cookieOf(a);
    // Browser 2 approves first: the account gets a key.
    const page2 = await consent(q, browser2);
    const approved = await post('/oauth/authorize', { ...page2.decision!, decision: 'approve' }, `${browser2}; _amalit_csrf=${page2.csrf}`);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const token = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, resource: OTHER_RESOURCE }).toString(),
    });
    const accessToken = ((await token.json()) as { access_token: string }).access_token;
    const signInsBefore = await db.signIn.count();
    // Browser 1 switches.
    const { res } = await switchFrom(baseQuery(), browser1);
    expect(res.status).toBe(200);
    expect(await db.userApiKey.count({ where: { userId: a, revokedAt: null } })).toBe(1);
    expect(await db.signIn.count()).toBe(signInsBefore);
    const gql = await fetch(`${base}/graphql`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ query: '{ myUserApiKeys { id } }' }),
    });
    const body = (await gql.json()) as { data?: { myUserApiKeys: unknown[] }; errors?: unknown };
    expect(body.errors).toBeUndefined();
    expect(body.data?.myUserApiKeys).toHaveLength(1);
    // Browser 2's sign-in still reaches consent as the account.
    const still = await consent(baseQuery(), browser2);
    expect(still.res.status).toBe(200);
    expect(still.html).toContain('Signed in as <strong>@pin7-a-6772');
  });

  describe('pin 8: the choice page after a switch', () => {
    const cases: Array<{ name: string; over: () => Query }> = [
      { name: 'login_provider=github', over: () => ({ login_provider: 'github' }) },
      { name: 'no provider', over: () => ({}) },
      { name: 'an /mcp resource', over: () => ({ resource: `${base}/mcp` }) },
    ];
    it.each(cases)('with $name: every provider and email are offered, never a straight bounce', async ({ over }) => {
      const { res, html } = await switchFrom(baseQuery(over()), await cookieOf(await mkUser('pin8-6772')));
      expect(res.status).toBe(200);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('cache-control')).toBe('no-store');
      const links = choiceLinks(html);
      expect(links.map((l) => l.text)).toEqual(['Continue with GitHub', 'Continue with Google', 'Continue with Apple', 'Continue with email']);
      // GitHub and Google ask for the account picker; Apple offers none we could confirm.
      expect(linkTo(html, '/auth/github?').searchParams.get('select_account')).toBe('1');
      expect(linkTo(html, '/auth/google?').searchParams.get('select_account')).toBe('1');
      expect(linkTo(html, '/auth/apple?').searchParams.has('select_account')).toBe(false);
      // The email link replaces login_provider (one value, email) and is the authorize URL itself.
      const email = linkTo(html, '/oauth/authorize?');
      expect(email.searchParams.getAll('login_provider')).toEqual(['email']);
      // No switch marker anywhere in the way back: the choice cannot loop.
      for (const l of links) expect(l.href).not.toMatch(/switch/i);
      for (const p of ['github', 'google', 'apple']) {
        const back = returnToOf(html, p);
        expect(back.startsWith('/oauth/authorize?')).toBe(true);
        expect(back).not.toMatch(/switch|select_account/i);
      }
    });

    it('the GitHub and Google addresses carry prompt=select_account after a switch, and not on a first visit', async () => {
      const { html } = await switchFrom(baseQuery(), await cookieOf(await mkUser('pin8b-6772')));
      for (const p of ['github', 'google']) {
        const start = linkTo(html, `/auth/${p}?`);
        const res = await get(`${start.pathname}${start.search}`);
        expect(res.status).toBe(302);
        expect(new URL(res.headers.get('location')!).searchParams.get('prompt')).toBe('select_account');
      }
      // First visit, signed out: straight to GitHub, no picker asked for.
      const first = await get(authorizePath(baseQuery()));
      expect(first.status).toBe(302);
      const bounce = first.headers.get('location')!;
      expect(bounce).toMatch(/^\/auth\/github\?return_to=/);
      const provider = await get(bounce);
      expect(new URL(provider.headers.get('location')!).searchParams.has('prompt')).toBe(false);
      const google = await get(`/auth/google?return_to=${encodeURIComponent(authorizePath(baseQuery()))}`);
      expect(new URL(google.headers.get('location')!).searchParams.has('prompt')).toBe(false);
      // The #168 first-visit prompt page links ask for no picker either.
      const prompt = await (await get(authorizePath(baseQuery({ resource: `${base}/mcp` })))).text();
      expect(prompt).not.toContain('select_account');
    });
  });

  it('pin 9: the round trip carries code_delivery=page and a state of 4096 characters', async () => {
    const state = randomBytes(3072).toString('base64url');
    expect(state).toHaveLength(4096);
    const q = baseQuery({ code_delivery: 'page', state });
    const { page, html } = await switchFrom(q, await cookieOf(await mkUser('pin9-a-6772')));
    expect(page.switchForm).toMatchObject({ code_delivery: 'page', state });
    const back = returnToOf(html);
    expect(Object.fromEntries(new URLSearchParams(back.split('?')[1]))).toEqual(q);
    const cookieB = await cookieOf(await mkUser('pin9-b-6772'));
    const again = await consent(Object.fromEntries(new URLSearchParams(back.split('?')[1])), cookieB);
    expect(again.decision).toMatchObject({ code_delivery: 'page', state });
    const approved = await post('/oauth/authorize', { ...again.decision!, decision: 'approve' }, `${cookieB}; _amalit_csrf=${again.csrf}`);
    expect(approved.status).toBe(200);
    expect(approved.headers.get('location')).toBeNull();
    expect(await db.authCode.count()).toBe(1);
  });

  describe('#7540 deferred pins', () => {
    const LOOPBACK = 'http://127.0.0.1:8765/callback';
    // A spy outlives its test otherwise, and the next spyOn returns it with the earlier calls still counted.
    afterEach(() => { vi.restoreAllMocks(); });
    const faultOnClientRead = () =>
      vi.spyOn(db.oAuthClient, 'findUnique').mockRejectedValueOnce(new Error('simulated database failure (7540)'));

    it('item 1: the code-page and loopback variants keep the switch form, its optional fields, and no unreplaced placeholder', async () => {
      await db.oAuthClient.update({ where: { clientId }, data: { redirectUris: [REDIRECT, LOOPBACK] } });
      const cookie = await cookieOf(await mkUser('item1-6772'));
      const state = 'st-7540-item1';
      // Code page variant: the decision form gains code_delivery right after state; the switch form carries both optional fields.
      const codePage = await consent(baseQuery({ code_delivery: 'page', login_provider: 'github', state }), cookie);
      expect(codePage.res.status).toBe(200);
      expect(codePage.html).not.toContain('{{');
      expect(codePage.decision).toMatchObject({ state, code_delivery: 'page' });
      expect(Object.keys(codePage.decision!).indexOf('code_delivery')).toBe(Object.keys(codePage.decision!).indexOf('state') + 1);
      expect(codePage.switchForm).toMatchObject({ state, code_delivery: 'page', login_provider: 'github' });
      expect(parseHTML(codePage.html).document.querySelector('#loopback-guidance')).toBeNull();
      // Loopback variant: the guidance line is present, the form is untouched, and the switch form still carries the optional field.
      const loop = await consent(baseQuery({ redirect_uri: LOOPBACK, login_provider: 'github', state }), cookie);
      expect(loop.res.status).toBe(200);
      expect(loop.html).not.toContain('{{');
      expect(parseHTML(loop.html).document.querySelector('#loopback-guidance')).not.toBeNull();
      expect(loop.decision).toMatchObject({ state, redirect_uri: LOOPBACK });
      expect(loop.decision).not.toHaveProperty('code_delivery');
      expect(loop.switchForm).toMatchObject({ state, redirect_uri: LOOPBACK, login_provider: 'github' });
      expect(loop.switchForm).not.toHaveProperty('code_delivery');
      // The plain variant: neither optional field when the request carried neither.
      const plain = await consent(baseQuery({ state }), cookie);
      expect(plain.switchForm).not.toHaveProperty('login_provider');
      expect(plain.switchForm).not.toHaveProperty('code_delivery');
      // And each variant's switch form works end to end.
      for (const [q, page] of [[baseQuery({ code_delivery: 'page', state }), codePage], [baseQuery({ redirect_uri: LOOPBACK, state }), loop]] as const) {
        const fresh = await consent(q, cookie);
        const res = await post('/oauth/authorize/switch', fresh.switchForm!, `${cookie}; _hadron_csrf=${fresh.csrf}`);
        expect(res.status, JSON.stringify(q)).toBe(200);
        expect(await res.text()).toContain('switch-choices');
        expect(page.switchForm).not.toBeNull();
      }
    });

    it('item 2: with two real sign-ins, switching one browser ends neither, and the other browser still approves on its own sign-in', async () => {
      const a = await mkUser('item2-a-6772');
      const expiresAt = new Date(Date.now() + 3_600_000);
      const sid1 = (await db.signIn.create({ data: { userId: a, method: 'email', expiresAt } })).id;
      const sid2 = (await db.signIn.create({ data: { userId: a, method: 'email', expiresAt } })).id;
      const browser1 = await cookieOf(a, { sid: sid1 });
      const browser2 = await cookieOf(a, { sid: sid2 });
      const { res } = await switchFrom(baseQuery(), browser1);
      expect(res.status).toBe(200);
      const rows = await db.signIn.findMany({ where: { userId: a }, orderBy: { id: 'asc' } });
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.endedAt === null && r.endReason === null)).toBe(true);
      const page2 = await consent(baseQuery(), browser2);
      expect(page2.res.status).toBe(200);
      const approved = await post('/oauth/authorize', { ...page2.decision!, decision: 'approve' }, `${browser2}; _hadron_csrf=${page2.csrf}`);
      expect(approved.status).toBe(302);
      expect((await db.authCode.findMany()).map((c) => c.signInId)).toEqual([sid2]);
    });

    it('item 3a: a database failure while the switch reads the client is a 500 that signs nobody out', async () => {
      const cookie = await cookieOf(await mkUser('item3a-6772'));
      const page = await consent(baseQuery(), cookie);
      const spy = faultOnClientRead();
      const res = await post('/oauth/authorize/switch', page.switchForm!, `${cookie}; _hadron_csrf=${page.csrf}`);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error: 'server_error' });
      expect(res.headers.getSetCookie().filter((c) => /^(amalit|hadron)_token=/.test(c))).toEqual([]);
      expect(await db.authCode.count()).toBe(0);
    });

    it('item 3b and 4: when the stale-form answer cannot judge the form (its own check rejects), it answers 500, not a hang, no start-again page, no code', async () => {
      const cookieA = await cookieOf(await mkUser('item3b-a-6772'));
      const cookieB = await cookieOf(await mkUser('item3b-b-6772'));
      const tab = await consent(baseQuery(), cookieA);
      for (const path of ['/oauth/authorize', '/oauth/authorize/switch']) {
        const spy = faultOnClientRead();
        // The form is for A; B posts it, so the CSRF check refuses and the stale-form answer judges the values.
        const res = await post(path, path === '/oauth/authorize' ? { ...tab.decision!, decision: 'approve' } : tab.switchForm!, `${cookieB}; _hadron_csrf=${tab.csrf}`);
        expect(spy, path).toHaveBeenCalledTimes(1);
        expect(res.status, path).toBe(500);
        const text = await res.text();
        expect(text, path).not.toContain('This page is out of date');
        expect(text, path).not.toContain('start-again');
        expect(res.headers.get('location'), path).toBeNull();
        expect(res.headers.getSetCookie().filter((c) => c.startsWith('hadron_token=')), path).toEqual([]);
        spy.mockRestore();
      }
      expect(await db.authCode.count()).toBe(0);
    });

    it('item 3c: only select_account=1 asks the provider for its picker; any other value, an empty one or a repeat does not', async () => {
      const returnTo = encodeURIComponent(authorizePath(baseQuery()));
      for (const provider of ['github', 'google']) {
        const asked = async (suffix: string) => {
          const res = await get(`/auth/${provider}?return_to=${returnTo}${suffix}`);
          expect(res.status, `${provider} ${suffix}`).toBe(302);
          return new URL(res.headers.get('location')!).searchParams.get('prompt');
        };
        expect(await asked('&select_account=1')).toBe('select_account');
        for (const bad of ['&select_account=0', '&select_account=true', '&select_account=', '&select_account=2', '&select_account=1%20',
          '&select_account=1&select_account=1', '&select_account[]=1', '&Select_Account=1']) {
          expect(await asked(bad), `${provider} ${bad}`).toBeNull();
        }
        expect(await asked('')).toBeNull();
      }
    });
  });
});
