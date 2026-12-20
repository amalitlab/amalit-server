/**
 * hadron-server#1716 (display-only slice): the OAuth consent page names the account that is signed in, on all three
 * variants (browser redirect, loopback redirect, code page), read from the user the server resolved from the cookie and
 * escaped like every other value. The account shown is the account the grant binds to: a form fetched as one account is
 * refused when the browser's account has changed, and no code is issued. Switch account and `prompt=` are #6772.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { signJwt } from './jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { authorizeUrl as authorizeUrlOf, openConsent, type ConsentParams } from '../test/oauthConsentFixture.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;

const REDIRECT = 'https://client.example.com/callback';
const LOOPBACK = 'http://127.0.0.1:53682/callback';
const RESOURCE = 'https://hadron.example/mcp';
const clientId = `dcr_${'f'.repeat(32)}`;
const params = (redirect = REDIRECT): ConsentParams => ({ base, clientId, redirect, resource: RESOURCE, state: 's1716' });

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId, clientName: 'C1716', redirectUris: [REDIRECT, LOOPBACK] } });
});

const mkUser = async (handle: string, email: string | null) =>
  (await db.user.create({ data: { id: generateId(), handle, email, roles: ['READER'] } })).id;
const cookieOf = async (userId: string, extra: Record<string, unknown> = {}) =>
  `hadron_token=${await signJwt({ sub: userId, roles: [], ...extra })}`;

/** The three variants of the one template: the redirect page, the loopback page and the code page. */
const VARIANTS: Array<{ name: string; url: () => string }> = [
  { name: 'browser redirect', url: () => authorizeUrlOf(params()) },
  { name: 'loopback redirect', url: () => authorizeUrlOf(params(LOOPBACK)) },
  { name: 'code page', url: () => `${authorizeUrlOf(params())}&code_delivery=page` },
];

describe('#1716 consent page names the signed-in account', () => {
  it.each(VARIANTS)('shows @handle (email) on the $name variant', async ({ url }) => {
    const cookie = await cookieOf(await mkUser('alice1716', 'alice1716@example.com'));
    const res = await fetch(url(), { redirect: 'manual', headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Signed in as <strong>@alice1716 (alice1716@example.com)</strong>');
  });

  it('shows the handle alone when the account has no email', async () => {
    const cookie = await cookieOf(await mkUser('noemail1716', null));
    const html = await (await fetch(VARIANTS[0].url(), { redirect: 'manual', headers: { cookie } })).text();
    expect(html).toContain('Signed in as <strong>@noemail1716</strong>');
    expect(html).not.toMatch(/@noemail1716 \(/);
  });

  it.each(VARIANTS)('escapes an XSS-style handle and email on the $name variant', async ({ url }) => {
    const handle = '<img src=x onerror=alert(1)>';
    const email = '"><script>alert(2)</script>@example.com';
    const cookie = await cookieOf(await mkUser(handle, email));
    const html = await (await fetch(url(), { redirect: 'manual', headers: { cookie } })).text();
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(2)');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;@example.com');
  });

  it('never fills a placeholder from the account or from the client name', async () => {
    const cookie = await cookieOf(await mkUser('{{clientName}}', '{{state}}@example.com'));
    await db.oAuthClient.update({ where: { clientId }, data: { clientName: '{{account}}' } });
    const html = await (await fetch(VARIANTS[0].url(), { redirect: 'manual', headers: { cookie } })).text();
    expect(html).toContain('Signed in as <strong>@{{clientName}} ({{state}}@example.com)</strong>');
    expect(html).toContain('<strong>{{account}}</strong>');
  });

  it('wraps a long handle inside the card: the line sits in a paragraph covered by the wrap rule (#3576)', async () => {
    const cookie = await cookieOf(await mkUser(`h${'Q'.repeat(60)}`, `${'e'.repeat(60)}@example.com`));
    const html = await (await fetch(VARIANTS[0].url(), { redirect: 'manual', headers: { cookie } })).text();
    expect(html).toContain(`@h${'Q'.repeat(60)} (${'e'.repeat(60)}@example.com)`);
    expect(html).toMatch(/<p[^>]*>Signed in as <strong>/);
    expect(html).toMatch(/h1, p, code, \.warn \{ overflow-wrap: anywhere; \}/);
  });

  it('is not cached: the page carries an email address', async () => {
    const cookie = await cookieOf(await mkUser('cache1716', 'cache1716@example.com'));
    const res = await fetch(VARIANTS[0].url(), { redirect: 'manual', headers: { cookie } });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses an approval when the browser account changed after the page, and issues no code', async () => {
    const a = await cookieOf(await mkUser('acct-a-1716', 'a1716@example.com'));
    const b = await cookieOf(await mkUser('acct-b-1716', 'b1716@example.com'));
    const { page, post, fields } = await openConsent(params(), a);
    expect(page.status).toBe(200);
    const csrfCookie = page.headers.getSetCookie().map((c) => c.match(/^_hadron_csrf=([^;]+)/)?.[1]).find(Boolean)!;
    const res = await fetch(`${base}/oauth/authorize`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${b}; _hadron_csrf=${csrfCookie}` },
      body: new URLSearchParams(fields!).toString(),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('location')).toBeNull();
    expect(await db.authCode.count()).toBe(0);
    // Control: the account the page named is the account that receives the grant.
    expect((await post!()).status).toBe(302);
    const codes = await db.authCode.findMany();
    expect(codes).toHaveLength(1);
    expect(codes[0].userId).toBe((await db.user.findUniqueOrThrow({ where: { handle: 'acct-a-1716' } })).id);
  });

  it('an impersonation token still never reaches consent', async () => {
    const id = await mkUser('imp1716', 'imp1716@example.com');
    const cookie = await cookieOf(id, { imp: { sid: 'support-1716', act: 'support-actor', org: 'support-org' } });
    // #7191: the sign-in bounce goes to GitHub only where GitHub sign-in is configured (the test env configures none).
    vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client-7191');
    vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret-7191');
    try {
      const res = await fetch(VARIANTS[0].url(), { redirect: 'manual', headers: { cookie } });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toMatch(/^\/auth\/github\?return_to=/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // #6844 F1: the account is the one the server resolved from the cookie, never one named by a query value or another row.
  it.each(VARIANTS)("A's page names A and B's page names B on the $name variant", async ({ url }) => {
    const a = await cookieOf(await mkUser('pin-a-6844', 'pin-a-6844@example.com'));
    const b = await cookieOf(await mkUser('pin-b-6844', 'pin-b-6844@example.com'));
    const pageA = await (await fetch(url(), { redirect: 'manual', headers: { cookie: a } })).text();
    const pageB = await (await fetch(url(), { redirect: 'manual', headers: { cookie: b } })).text();
    expect(pageA).toContain('Signed in as <strong>@pin-a-6844 (pin-a-6844@example.com)</strong>');
    expect(pageA).not.toContain('pin-b-6844');
    expect(pageB).toContain('Signed in as <strong>@pin-b-6844 (pin-b-6844@example.com)</strong>');
    expect(pageB).not.toContain('pin-a-6844');
  });

  it.each(['login_hint', 'user', 'user_id', 'handle', 'email', 'account'])('a stray %s query value changes nothing', async (key) => {
    await mkUser('stray-other-6844', 'stray-other-6844@example.com');
    const cookie = await cookieOf(await mkUser('stray-me-6844', 'stray-me-6844@example.com'));
    const plain = await (await fetch(VARIANTS[0].url(), { redirect: 'manual', headers: { cookie } })).text();
    const strayed = await (await fetch(`${VARIANTS[0].url()}&${key}=stray-other-6844%40example.com`, { redirect: 'manual', headers: { cookie } })).text();
    expect(strayed).toContain('Signed in as <strong>@stray-me-6844 (stray-me-6844@example.com)</strong>');
    expect(strayed).not.toContain('stray-other-6844');
    expect(plain).toContain('Signed in as <strong>@stray-me-6844 (stray-me-6844@example.com)</strong>');
  });

  // #6844 F2 (cor:aut:020:03): an account deleted after the session check and before the account read gets no page.
  it('an account deleted between the session check and the account read gets the 401, with no handle, no email and no code', async () => {
    const userId = await mkUser('gone-6844', 'gone-6844@example.com');
    const cookie = await cookieOf(userId);
    type Args = { where?: { id?: string }; select?: Record<string, boolean> };
    let fired = false;
    // Both methods, so the pin survives the read moving from findUnique to findFirst.
    const spies = (['findUnique', 'findFirst'] as const).map((method) => {
      const original = db.user[method].bind(db.user) as unknown as (args: Args) => Promise<unknown>;
      return vi.spyOn(db.user, method).mockImplementation(((args: Args) => {
        // The account read is the one that selects the handle: delete the account just before it runs.
        if (!fired && args?.where?.id === userId && args.select?.handle) {
          fired = true;
          return db.user.update({ where: { id: userId }, data: { deletedAt: new Date() } }).then(() => original(args));
        }
        return original(args);
      }) as never);
    });
    try {
      const res = await fetch(VARIANTS[0].url(), { redirect: 'manual', headers: { cookie } });
      expect(fired).toBe(true);
      const body = await res.text();
      expect(res.status).toBe(401);
      expect(JSON.parse(body)).toEqual({ error: 'unauthorized', error_description: 'Not signed in' });
      expect(body).not.toContain('gone-6844');
      expect(res.headers.get('location')).toBeNull();
      expect(await db.authCode.count()).toBe(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
