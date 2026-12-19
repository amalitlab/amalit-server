/**
 * #7191 — `GET /oauth/authorize` without a `login_provider` signs in with the FIRST CONFIGURED provider in the fixed
 * order GitHub, Google, Apple, else with email (Logan's ruling on the issue). Before, the default was GitHub on every
 * deployment, so on a server without GitHub (Google only) `hadron login` and a connector's sign-in went to
 * `/auth/github`, which answers 503 since #7190.
 *
 * "Configured" is #7190's shared `isSignInProviderConfigured`, never a second check. A provider the caller NAMES that
 * is not configured is still refused: the bounce goes to that provider's own route, which answers 503; it never
 * falls through to another provider.
 *
 * Env is read per request, so each test sets every provider's variables itself (set or empty).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../startServerFixture.js';

const htmlValue = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const anchors = (html: string) =>
  [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
    cls: /class="([^"]*)"/.exec(m[1])?.[1] ?? '',
    href: htmlValue(/href="([^"]*)"/.exec(m[1])?.[1] ?? ''),
    text: m[2].replace(/<[^>]*>/g, '').trim(),
  }));
/** The prompt page's main button: the first `<a class="button">`. */
const mainButton = (html: string) => {
  const a = anchors(html).find((x) => x.cls === 'button');
  if (!a) throw new Error('fixture: the prompt page has no <a class="button">');
  return a;
};

let server: Server;
let baseUrl: string;
const REDIRECT = 'com.hadronmemory.ios://oauth/callback';
const clientId = `dcr_${'d'.repeat(32)}`;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
});
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId, clientName: 'Claude Desktop', redirectUris: [REDIRECT] } });
});
afterEach(() => { vi.unstubAllEnvs(); });

const ENV = {
  github: ['GITHUB_OAUTH_APP_CLIENT_ID', 'GITHUB_OAUTH_APP_CLIENT_SECRET'],
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  apple: ['APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'],
} as const;
type Provider = keyof typeof ENV;
/** Exactly `configured` are configured; every other provider's variables are empty. */
function configure(...configured: Provider[]) {
  for (const [p, vars] of Object.entries(ENV) as [Provider, readonly string[]][]) {
    for (const v of vars) vi.stubEnv(v, configured.includes(p) ? `x-${v}` : '');
  }
}

/** `connector: true` makes it an MCP connector flow (resource === origin/mcp), which gets the prompt page. */
const query = (overrides: Record<string, string | undefined> = {}, connector = false) => {
  const p = new URLSearchParams();
  const merged: Record<string, string | undefined> = {
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    resource: connector ? `${baseUrl}/mcp` : 'https://api.example.test/other', state: 'opaque-state', ...overrides,
  };
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) p.set(k, v);
  return p.toString();
};
const get = (path: string) => fetch(`${baseUrl}${path}`, { redirect: 'manual' });
const authorize = (q: string) => get(`/oauth/authorize?${q}`);

/** The default (CLI) flow's bounce target: `/auth/<provider>`. A response that is not a 302 throws with its status. */
async function bouncePath(q: string): Promise<string> {
  const res = await authorize(q);
  if (res.status !== 302) throw new Error(`expected a 302 bounce, got ${res.status}`);
  return new URL(res.headers.get('location')!, 'http://placeholder.invalid').pathname;
}

describe('#7191 the default sign-in provider is the first configured one (GitHub, Google, Apple), else email', () => {
  it('with GitHub configured, the default is unchanged: GitHub, whatever else is configured', async () => {
    for (const set of [['github'], ['github', 'google'], ['github', 'google', 'apple'], ['github', 'apple']] as Provider[][]) {
      configure(...set);
      expect(await bouncePath(query()), set.join('+')).toBe('/auth/github');
      const html = await (await authorize(query({}, true))).text();
      const main = mainButton(html);
      expect(main.text, set.join('+')).toBe('Continue with GitHub');
      expect(new URL(main.href, 'http://placeholder.invalid').pathname, set.join('+')).toBe('/auth/github');
    }
  });

  it('with Google only, the default and the prompt page main button are Google, and no GitHub link is offered', async () => {
    configure('google');
    expect(await bouncePath(query())).toBe('/auth/google');
    const q = query({}, true);
    const html = await (await authorize(q)).text();
    const main = mainButton(html);
    expect(main.text).toBe('Continue with Google');
    const url = new URL(main.href, 'http://placeholder.invalid');
    expect(url.origin).toBe('http://placeholder.invalid');
    expect(url.pathname).toBe('/auth/google');
    expect(url.searchParams.get('return_to')).toBe(`/oauth/authorize?${q}`);
    expect(html).not.toContain('GitHub');
    expect(html).not.toContain('/auth/github');
    // Google appears once, as the main button, never again as a second link.
    expect(anchors(html).filter((a) => a.text === 'Continue with Google')).toHaveLength(1);
    expect(anchors(html).some((a) => a.text === 'Use email instead')).toBe(true);
  });

  it('with Google and Apple but not GitHub, Google is the default and Apple is still offered', async () => {
    configure('google', 'apple');
    expect(await bouncePath(query())).toBe('/auth/google');
    const html = await (await authorize(query({}, true))).text();
    expect(mainButton(html).text).toBe('Continue with Google');
    expect(anchors(html).filter((a) => a.text === 'Continue with Apple')).toHaveLength(1);
  });

  it('with Apple only, the default is Apple', async () => {
    configure('apple');
    expect(await bouncePath(query())).toBe('/auth/apple');
    const html = await (await authorize(query({}, true))).text();
    expect(mainButton(html).text).toBe('Continue with Apple');
    expect(html).not.toContain('/auth/github');
    expect(html).not.toContain('/auth/google');
  });

  it('with no provider configured, the default is email: the CLI flow gets the email page, the prompt page main button is email', async () => {
    configure();
    const cli = await authorize(query());
    expect(cli.status).toBe(200);
    const cliHtml = await cli.text();
    expect(cliHtml).toContain('action="/oauth/authorize/email"');
    expect(cliHtml).not.toContain('/auth/github');

    const q = query({}, true);
    const res = await authorize(q);
    expect(res.status).toBe(200);
    const html = await res.text();
    const main = mainButton(html);
    expect(main.text).toBe('Continue with email');
    const url = new URL(main.href, baseUrl);
    expect(url.origin).toBe(baseUrl);
    expect(url.pathname).toBe('/oauth/authorize');
    expect(url.searchParams.get('login_provider')).toBe('email');
    expect(url.searchParams.get('client_id')).toBe(clientId);
    for (const p of ['github', 'google', 'apple']) expect(html, p).not.toContain(`/auth/${p}`);
    expect(html).not.toContain('GitHub');
    // The main button already is email: no second "Use email instead" link.
    expect(anchors(html).some((a) => a.text === 'Use email instead')).toBe(false);
    // The main button reaches the email page.
    const email = await get(`${url.pathname}${url.search}`);
    expect(email.status).toBe(200);
    expect(await email.text()).toContain('action="/oauth/authorize/email"');
  });

  it('a named provider that is not configured is refused: the bounce stays on it and its route answers 503', async () => {
    const cases: [Provider, Provider[]][] = [['github', ['google']], ['google', ['github']], ['apple', ['github', 'google']]];
    for (const [named, others] of cases) {
      configure(...others);
      for (const connector of [false, true]) {
        const q = query({ login_provider: named }, connector);
        const res = await authorize(q);
        expect(res.status, `${named} connector=${connector}`).toBe(302);
        const location = res.headers.get('location')!;
        expect(new URL(location, 'http://placeholder.invalid').pathname, `${named} connector=${connector}`).toBe(`/auth/${named}`);
        expect((await get(location)).status, `${named} route`).toBe(503);
      }
    }
  });

  it('B-F4: a half-configured GitHub or Apple is skipped by the CLI bounce and the prompt page', async () => {
    configure('google');
    vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'x-only-the-id');
    vi.stubEnv('APPLE_CLIENT_ID', 'x-only-the-id');
    expect(await bouncePath(query())).toBe('/auth/google');
    const html = await (await authorize(query({}, true))).text();
    expect(mainButton(html).text).toBe('Continue with Google');
    expect(html).not.toContain('/auth/github');
    expect(html).not.toContain('/auth/apple');
  });

  it('B-F4: an explicit login_provider=email on a connector flow gets the email page, whatever is configured', async () => {
    configure('github', 'google', 'apple');
    const res = await authorize(query({ login_provider: 'email' }, true));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('action="/oauth/authorize/email"');
    expect(html).not.toContain('is asking to connect to your Hadron account');
  });

  it('B-F4: with GitHub first, the main button is GitHub and Google and Apple are each offered once, with the fallback line naming GitHub', async () => {
    configure('github', 'google', 'apple');
    const q = query({}, true);
    const html = await (await authorize(q)).text();
    const links = anchors(html);
    expect(links.map((a) => a.text)).toEqual(['Continue with GitHub', 'Continue with Google', 'Continue with Apple', 'Use email instead']);
    for (const a of links.slice(1, 3)) {
      const url = new URL(a.href, 'http://placeholder.invalid');
      expect(url.pathname).toBe(`/auth/${a.text.replace('Continue with ', '').toLowerCase()}`);
      expect(url.searchParams.get('return_to')).toBe(`/oauth/authorize?${q}`);
    }
    expect(html).toContain('No GitHub account?');
    expect(html).not.toContain('{{');
  });

  /** One raw HTTP/1.1 GET with `target` as the request line's target, byte for byte (fetch would percent-encode it). */
  function rawGet(target: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect(Number(new URL(baseUrl).port), '127.0.0.1', () => {
        socket.write(`GET ${target} HTTP/1.1\r\nHost: ${new URL(baseUrl).host}\r\nConnection: close\r\n\r\n`);
      });
      let out = '';
      socket.setEncoding('utf8');
      socket.on('data', (d) => { out += d; });
      socket.on('end', () => resolve(out));
      socket.on('error', reject);
    });
  }

  it('S-F1: a literal quote and < in the query never reach the page unescaped, in the fallback line or the email main button', async () => {
    const hostile = `x"><b>7201</b>`;
    for (const configured of [['github'], []] as Provider[][]) {
      configure(...configured);
      const target = `/oauth/authorize?${query({}, true)}&zz=${hostile}`;
      const raw = await rawGet(target);
      expect(raw.slice(0, 200), configured.join('+') || 'none').toMatch(/^HTTP\/1.1 200/);
      const html = raw.slice(raw.indexOf('\r\n\r\n') + 4);
      expect(html, 'a raw < from the query').not.toContain('<b>7201');
      expect(html, 'a raw quote closing an attribute').not.toContain('zz=x"');
      const emailHrefs = anchors(html).filter((a) => a.text === 'Use email instead' || a.text === 'Continue with email');
      expect(emailHrefs).toHaveLength(1);
      // The href, unescaped as a browser reads it, is the original query with `&login_provider=email` appended.
      expect(emailHrefs[0].href).toBe(`${target}&login_provider=email`);
    }
  });
});
