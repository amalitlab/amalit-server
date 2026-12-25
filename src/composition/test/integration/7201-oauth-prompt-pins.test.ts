/**
 * #7201 — pins on the OAuth sign-in prompt deferred from #7200 (#7191, the default sign-in provider). The code is
 * right today; these hold it there.
 *
 * - B-F4: a half-configured provider falls to the next one; an explicit `login_provider=email` on a connector flow
 *   gets the email page, not the prompt; the GitHub-first page offers Google and Apple as further links, in order; the
 *   fallback line names the main button's provider.
 * - S-F1: `emailUrl` carries the original query, so a literal quote or `<` sent on the request line (a raw socket:
 *   `fetch` would percent-encode them) must reach the page only escaped, both in the `{{emailFallback}}` fragment and in
 *   the email-default main button, and each href must round-trip to the URL the server built.
 *
 * Env is read per request, so each test sets every provider's variables itself (set or empty).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { configureSignInProviders } from '../../../modules/auth/test/signInProviderEnv.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../startServerFixture.js';

const htmlValue = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** Each anchor: its class, its href exactly as written in the markup, the href unescaped, and its text. */
const anchors = (html: string) =>
  [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => {
    const rawHref = /href="([^"]*)"/.exec(m[1])?.[1] ?? '';
    return { cls: /class="([^"]*)"/.exec(m[1])?.[1] ?? '', rawHref, href: htmlValue(rawHref), text: m[2].replace(/<[^>]*>/g, '').trim() };
  });
const buttons = (html: string) => anchors(html).filter((a) => a.cls === 'button');
/** The `{{emailFallback}}` line's text, or null when the page has none. */
const fallbackLine = (html: string) => {
  const m = /<p class="muted">(No [\s\S]*?)<\/p>/.exec(html);
  return m ? m[1].replace(/<[^>]*>/g, '').trim() : null;
};

let server: Server;
let baseUrl: string;
let port: number;
const REDIRECT = 'com.hadronmemory.ios://oauth/callback';
const clientId = `dcr_${'e'.repeat(32)}`;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
});
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId, clientName: 'Claude Desktop', redirectUris: [REDIRECT] } });
});
afterEach(() => { vi.unstubAllEnvs(); });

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
const authorize = (q: string) => fetch(`${baseUrl}/oauth/authorize?${q}`, { redirect: 'manual' });

/** The CLI flow's bounce target, `/auth/<provider>`; throws with the status when the answer is not a 302. */
async function bouncePath(q: string): Promise<string> {
  const res = await authorize(q);
  if (res.status !== 302) throw new Error(`expected a 302 sign-in bounce, got ${res.status}`);
  return new URL(res.headers.get('location')!, 'http://placeholder.invalid').pathname;
}

/**
 * GET `target` exactly as written, over a raw socket, so no client re-encodes it. Answers the status and body. The
 * prompt page is sent with a Content-Length (`res.send`), so a chunked answer, a malformed status line or a socket that
 * stays open past 10 s is a fixture failure, never a parse.
 */
function rawGet(target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.setTimeout(10_000, () => socket.destroy(new Error('rawGet: no complete answer within 10 s')));
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf('\r\n\r\n');
      if (split < 0) return reject(new Error('rawGet: no header terminator'));
      const head = raw.subarray(0, split).toString('latin1');
      const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(head)?.[1]);
      if (!Number.isInteger(status)) return reject(new Error(`rawGet: malformed status line: ${head.split('\r\n')[0]}`));
      if (/\r\ntransfer-encoding:/i.test(head)) return reject(new Error('rawGet: a transfer-encoded answer; expected Content-Length'));
      resolve({ status, body: raw.subarray(split + 4).toString('utf8') });
    });
  });
}

describe('#7201 B-F4 the default provider and the prompt page', () => {
  it('a half-configured GitHub falls to the next configured provider, on the CLI bounce and the prompt page', async () => {
    for (const [missing, next] of [['GITHUB_OAUTH_APP_CLIENT_SECRET', 'google'], ['GITHUB_OAUTH_APP_CLIENT_ID', 'google']] as const) {
      configureSignInProviders(['github', 'google'], [missing]);
      expect(await bouncePath(query()), missing).toBe(`/auth/${next}`);
      const html = await (await authorize(query({}, true))).text();
      expect(buttons(html)[0].text, missing).toBe('Continue with Google');
      expect(html, missing).not.toContain('/auth/github');
    }
    configureSignInProviders(['github', 'apple'], ['GITHUB_OAUTH_APP_CLIENT_SECRET']);
    expect(await bouncePath(query())).toBe('/auth/apple');
  });

  it('a half-configured Apple falls to email when nothing follows it', async () => {
    for (const missing of ['APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY']) {
      configureSignInProviders(['apple'], [missing]);
      const cli = await authorize(query());
      expect(cli.status, missing).toBe(200);
      expect(await cli.text(), missing).toContain('action="/oauth/authorize/email"');
      const html = await (await authorize(query({}, true))).text();
      expect(buttons(html).map((b) => b.text), missing).toEqual(['Continue with email']);
      expect(html, missing).not.toContain('/auth/apple');
    }
  });

  it('an unknown login_provider is refused on both flows before any label is read (BLIND P2-1 on #7297)', async () => {
    // signInProviderLabel throws for a provider with no label; LOGIN_PROVIDERS refuses such a value first, so the
    // throw is unreachable from a request. Pinned on the CLI flow and on the connector flow.
    configureSignInProviders(['github', 'google', 'apple']);
    for (const connector of [false, true]) {
      for (const p of ['gitlab', 'toString', '__proto__', 'Email', '']) {
        const res = await authorize(query({ login_provider: p }, connector));
        expect(res.status, `${p} connector=${connector}`).toBe(302);
        const to = new URL(res.headers.get('location')!);
        expect(`${to.protocol}//${to.host}${to.pathname}`, `${p} connector=${connector}`).toBe(REDIRECT);
        expect(to.searchParams.get('error'), `${p} connector=${connector}`).toBe('invalid_request');
      }
    }
  });

  it('an explicit login_provider=email on a connector flow gets the email page, not the prompt', async () => {
    configureSignInProviders(['github', 'google', 'apple']);
    const res = await authorize(query({ login_provider: 'email' }, true));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('action="/oauth/authorize/email"');
    expect(html).not.toContain('Continue with');
    expect(html).not.toContain('/auth/');
  });

  it('with every provider configured, GitHub is the main button and Google then Apple follow, each once, same return_to', async () => {
    configureSignInProviders(['github', 'google', 'apple']);
    const q = query({}, true);
    const html = await (await authorize(q)).text();
    const links = buttons(html);
    expect(links.map((b) => b.text)).toEqual(['Continue with GitHub', 'Continue with Google', 'Continue with Apple']);
    links.forEach((b, i) => {
      const url = new URL(b.href, 'http://placeholder.invalid');
      expect(url.origin).toBe('http://placeholder.invalid');
      expect(url.pathname).toBe(`/auth/${['github', 'google', 'apple'][i]}`);
      expect(url.searchParams.get('return_to')).toBe(`/oauth/authorize?${q}`);
    });
  });

  it("the fallback line names the main button's provider, and is absent when the main button is email", async () => {
    const cases: [Parameters<typeof configureSignInProviders>[0], string | null][] = [
      [['github', 'google', 'apple'], 'No GitHub account? Use email instead'],
      [['google', 'apple'], 'No Google account? Use email instead'],
      [['apple'], 'No Apple account? Use email instead'],
      [[], null],
    ];
    for (const [configured, line] of cases) {
      configureSignInProviders(configured);
      const html = await (await authorize(query({}, true))).text();
      expect(fallbackLine(html), configured.join('+') || 'none').toBe(line);
    }
  });
});

describe('#7201 S-F1 emailUrl reaches the page only escaped, and its hrefs round-trip', () => {
  // Sent as written: a literal quote, apostrophe and angle brackets in the query, which fetch would percent-encode; the
  // String.replace patterns `$&`, `$'` and `` $` ``, and a template placeholder, none of which may be expanded (B-F1, BLIND
  // P2-2 and F9 on #7297): the query reaches the page only as a renderTemplate value, substituted once.
  const HOSTILE = `&probe="><svg/onload=alert(1)>'<b>&dollar=$&$'$\`&tpl={{clientName}}{{emailFallback}}`;
  const target = () => `/oauth/authorize?${query({}, true)}${HOSTILE}`;
  const expectedEmailUrl = () => `${target()}&login_provider=email`;

  function expectNoRawProbe(html: string) {
    expect(html).not.toContain('"><svg/onload');
    expect(html).not.toContain('<svg/onload');
    expect(html).not.toContain(`'<b>`);
    expect(html).not.toMatch(/href="[^"]*'/);
    // The placeholders in the query stay literal: never replaced by the client name or the fallback line.
    expect(html).toContain('tpl={{clientName}}{{emailFallback}}');
    expect(html).not.toContain('tpl=Claude Desktop');
  }

  it('the request line really carries the raw characters to the server (the probe reaches the page)', async () => {
    configureSignInProviders(['github']);
    const { status, body } = await rawGet(target());
    expect(status).toBe(200);
    expect(body).toContain('&lt;svg/onload=alert(1)&gt;');
  });

  it('in the {{emailFallback}} fragment (a provider is the main button)', async () => {
    configureSignInProviders(['github']);
    const { status, body } = await rawGet(target());
    expect(status).toBe(200);
    expectNoRawProbe(body);
    const fallback = anchors(body).find((a) => a.text === 'Use email instead');
    expect(fallback).toBeDefined();
    expect(fallback!.rawHref).toContain('&quot;&gt;&lt;svg');
    expect(fallback!.rawHref).toContain("dollar=$&amp;$&#39;$`");
    expect(fallback!.href).toBe(expectedEmailUrl());
  });

  it('in the main button when the default is email', async () => {
    configureSignInProviders([]);
    const { status, body } = await rawGet(target());
    expect(status).toBe(200);
    expectNoRawProbe(body);
    const main = buttons(body)[0];
    expect(main.text).toBe('Continue with email');
    expect(main.rawHref).toContain('&quot;&gt;&lt;svg');
    expect(main.rawHref).toContain("dollar=$&amp;$&#39;$`");
    expect(main.href).toBe(expectedEmailUrl());
    expect(anchors(body).some((a) => a.text === 'Use email instead')).toBe(false);
  });
});
