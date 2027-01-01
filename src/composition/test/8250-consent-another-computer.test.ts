/**
 * #8250 (hrn:node:hadronmemory.com:specs:cor:aut:030:01, option 2) — the consent page offers "I'm on another computer".
 * Chosen, the approval ends on the code page showing the whole callback address; not chosen, it redirects exactly as
 * before. The choice is the person's: nothing is read from the redirect address or the client's host.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { generateId } from '../../shared/lib/id.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

let server: Server;
let baseUrl: string;
let cookie: string;
const RESOURCE = 'https://hadron.example/mcp';
const CLIENT = `dcr_${'e'.repeat(32)}`;
const LOOPBACK = 'http://127.0.0.1:8765/callback';
const LOOKALIKE = 'http://localhost.evil.test:8765/callback';
const REMOTE = 'https://app.example.test/callback';

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
beforeEach(async () => {
  await cleanDb(db);
  await db.oAuthClient.create({ data: { clientId: CLIENT, clientName: 'Choice CLI', redirectUris: [LOOPBACK, LOOKALIKE, REMOTE] } });
  const user = await db.user.create({ data: { id: generateId(), handle: 'choice', githubUsername: 'choice', roles: ['CONTRIBUTOR'] } });
  cookie = `amalit_token=${await signJwt({ sub: user.id, roles: ['CONTRIBUTOR'] })}`;
});
afterEach(() => { vi.restoreAllMocks(); });

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
type Params = Record<string, string>;
/** Consent GET, then POST the form's own hidden fields plus `extra` (what a browser sends for a checked box). */
async function consent(redirect: string, challenge: string, query: Params = {}, extra: Params = {}) {
  const p = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: redirect, code_challenge: challenge,
    code_challenge_method: 'S256', resource: RESOURCE, state: 'st8', ...query,
  });
  const res = await fetch(`${baseUrl}/oauth/authorize?${p}`, { redirect: 'manual', headers: { cookie } });
  expect(res.status).toBe(200);
  const html = await res.text();
  const fields: Params = { decision: 'approve' };
  for (const input of parseHTML(html).document.querySelectorAll('form input[type="hidden"]')) {
    fields[input.getAttribute('name')!] = input.getAttribute('value') ?? '';
  }
  Object.assign(fields, extra);
  const csrf = res.headers.get('set-cookie')!.match(/_amalit_csrf=([^;]+)/)![1];
  const post = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `${cookie}; _amalit_csrf=${csrf}` },
    body: new URLSearchParams(fields).toString(),
  });
  return { html, post };
}
/** linkedom keeps a textarea's entities as written; a browser decodes them. */
const unescapeAmp = (t: string) => t.replace(/&amp;/g, '&');
const CHOSEN = { another_computer: '1' };

/**
 * #8265 — runs the served page's own script over a stand-in for the three elements it reads. The field measures as a
 * browser's does: with a fixed height it never reports less than that height, so a script that forgets `auto` cannot
 * shrink it.
 */
function mountCodePage(page: string, clipboard?: { writeText: (text: string) => Promise<void> }) {
  const { document } = parseHTML(page);
  let content = 100;
  const on: Record<string, () => void> = {};
  const field = {
    value: unescapeAmp(document.querySelector('#code')!.textContent!),
    style: { height: '' },
    get scrollHeight() { return this.style.height === 'auto' ? content : Math.max(content, parseInt(this.style.height || '0', 10)); },
    selected: 0,
    select() { this.selected += 1; },
    focus() {},
    addEventListener() {},
  };
  const status = { textContent: '' };
  const copy = { hidden: true, addEventListener(_type: string, listener: () => void) { on.click = listener; } };
  const elements: Record<string, unknown> = { code: field, status, copy };
  runInNewContext(document.querySelector('script')!.textContent!, {
    document: { getElementById: (id: string) => elements[id] },
    navigator: { clipboard },
    window: { addEventListener: (type: string, listener: () => void) => { on[type] = listener; } },
  });
  return {
    field, status, copy,
    async click() { on.click(); await new Promise((resolve) => setImmediate(resolve)); },
    /** The window changes width, so the text wraps to `height`. */
    resize(height: number) { content = height; on.resize?.(); },
  };
}
const chosenPage = async () => (await consent(LOOPBACK, pkce().challenge, {}, CHOSEN)).post.text();

describe('#8250 the consent page offers the choice', () => {
  it.each([LOOPBACK, LOOKALIKE, REMOTE])('shows an unchecked box for %s, whatever the redirect address, and no code_delivery field', async (redirect) => {
    const { html } = await consent(redirect, pkce().challenge);
    const box = parseHTML(html).document.querySelector('input[name="another_computer"]')!;
    expect(box.getAttribute('type')).toBe('checkbox');
    expect(box.hasAttribute('checked')).toBe(false);
    expect(box.getAttribute('form')).toBe('consent-decision');
    expect(parseHTML(html).document.querySelector('form#consent-decision')).not.toBeNull();
    expect(html).toContain('I’m on another computer');
    expect(html).not.toContain('code_delivery');
  });

  it('a request that already asked for the code page has no box: nothing to choose', async () => {
    const { html } = await consent(LOOPBACK, pkce().challenge, { code_delivery: 'page' });
    expect(html).not.toContain('another_computer');
  });
});

describe('#8250 not chosen: the approval redirects exactly as today', () => {
  it.each([LOOPBACK, REMOTE])('%s: 302 to the redirect address with code and state', async (redirect) => {
    const { post } = await consent(redirect, pkce().challenge);
    expect(post.status).toBe(302);
    const u = new URL(post.headers.get('location')!);
    expect(`${u.origin}${u.pathname}`).toBe(new URL(redirect).origin + new URL(redirect).pathname);
    expect(u.searchParams.get('code')).toMatch(/^[0-9a-f]{64}$/);
    expect(u.searchParams.get('state')).toBe('st8');
    expect(await db.authCode.count({ where: { entryHandle: { not: null } } })).toBe(0);
  });

  it.each(['0', 'on', 'true', ''])('a posted another_computer=%j is not the choice: it redirects', async (value) => {
    const { post } = await consent(LOOPBACK, pkce().challenge, {}, { another_computer: value });
    expect(post.status).toBe(302);
  });
});

describe('#8250 chosen: the page shows the callback address', () => {
  async function chosen(redirect = LOOPBACK) {
    const { verifier, challenge } = pkce();
    const { post } = await consent(redirect, challenge, {}, CHOSEN);
    return { post, verifier };
  }

  it('answers 200 with no redirect, the whole address in a read-only field with a copy button, and the protections', async () => {
    const { post } = await chosen();
    expect(post.status).toBe(200);
    expect(post.headers.get('location')).toBeNull();
    expect(post.headers.get('cache-control')).toBe('no-store');
    expect(post.headers.get('referrer-policy')).toBe('no-referrer');
    expect(post.headers.get('x-frame-options')).toBe('DENY');
    const csp = post.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toMatch(/https?:/);
    const page = await post.text();
    const { document } = parseHTML(page);
    const field = document.querySelector('#code')!;
    expect(field.tagName).toBe('TEXTAREA');
    expect(field.hasAttribute('readonly')).toBe(true);
    const shown = new URL(unescapeAmp(field.textContent!));
    expect(`${shown.origin}${shown.pathname}`).toBe(LOOPBACK);
    expect(shown.searchParams.get('code')).toMatch(/^[0-9a-f]{16}\.[0-9a-f]{64}$/);
    expect(shown.searchParams.get('state')).toBe('st8');
    expect(document.querySelector('#copy')!.textContent).toBe('Copy address');
    expect(page).toContain('Choice CLI');
  });

  it('loads nothing from anywhere else: no src or href, one script and it carries the policy nonce', async () => {
    const { post } = await chosen();
    const page = await post.text();
    const { document } = parseHTML(page);
    expect(document.querySelectorAll('link, a, iframe, form, object, embed').length).toBe(0);
    expect([...document.querySelectorAll('[src]')].every((e) => e.tagName === 'IMG' && e.getAttribute('src')!.startsWith('data:'))).toBe(true);
    // The only address on the page is the one shown for copying; everything else is local or a data: image.
    expect(page.replace(/data:[^"]*/g, '').replace(/<textarea[^>]*>[^<]*<\/textarea>/, '')).not.toMatch(/https?:\/\//);
    const scripts = [...document.querySelectorAll('script')];
    expect(scripts).toHaveLength(1);
    const nonce = scripts[0].getAttribute('nonce')!;
    expect(post.headers.get('content-security-policy')).toContain(`script-src 'nonce-${nonce}'`);
  });

  it('the shown code is the existing grant: it redeems once, with the verifier, and is then refused', async () => {
    const { post, verifier } = await chosen();
    const shown = new URL(unescapeAmp(parseHTML(await post.text()).document.querySelector('#code')!.textContent!));
    const code = shown.searchParams.get('code')!;
    const row = await db.authCode.findUniqueOrThrow({ where: { codeHash: createHash('sha256').update(code).digest('hex') } });
    expect(row.entryHandle).toBe(code.split('.')[0]);
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);
    const redeem = (v: string) => fetch(`${baseUrl}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: CLIENT, redirect_uri: LOOPBACK, code_verifier: v, resource: RESOURCE }).toString(),
    });
    expect((await redeem(verifier)).status).toBe(200);
    expect((await redeem(verifier)).status).toBe(400);
  });

  it('the code and the address reach no log', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    const writes = [vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write')];
    const { post } = await chosen();
    const code = new URL(unescapeAmp(parseHTML(await post.text()).document.querySelector('#code')!.textContent!)).searchParams.get('code')!;
    const seen = [...spies, ...writes].flatMap((s) => s.mock.calls.map((c) => String(c[0]))).join('\n');
    expect(seen).not.toContain(code.split('.')[1]);
    expect(seen).not.toContain('/callback?code=');
  });

  it('the checkbox is tied to its helper text', async () => {
    const { html } = await consent(LOOPBACK, pkce().challenge);
    expect(parseHTML(html).document.querySelector('input[name="another_computer"]')!.getAttribute('aria-describedby')).toBe('another-computer-help');
    expect(parseHTML(html).document.querySelector('#another-computer-help')).not.toBeNull();
  });

  it('the field grows to its text, so the whole address stays visible', async () => {
    const { field } = mountCodePage(await chosenPage());
    expect(field.style.height).toBe('102px');
  });

  it('the field follows its text when the window is resized, taller and shorter', async () => {
    const mounted = mountCodePage(await chosenPage());
    mounted.resize(180);
    expect(mounted.field.style.height).toBe('182px');
    mounted.resize(60);
    expect(mounted.field.style.height).toBe('62px');
  });

  it('the copy button appears, copies the whole address and says so', async () => {
    const writeText = vi.fn(async () => {});
    const mounted = mountCodePage(await chosenPage(), { writeText });
    expect(mounted.copy.hidden).toBe(false);
    await mounted.click();
    expect(writeText).toHaveBeenCalledWith(mounted.field.value);
    expect(mounted.field.value).toContain(`${LOOPBACK}?code=`);
    expect(mounted.status.textContent).toBe('Address copied.');
  });

  it.each([
    ['there is no clipboard', undefined],
    ['the clipboard refuses', { writeText: async () => { throw new Error('denied'); } }],
  ])('when %s, the address is selected and the page says how to copy it by hand', async (_case, clipboard) => {
    const mounted = mountCodePage(await chosenPage(), clipboard);
    await mounted.click();
    expect(mounted.field.selected).toBe(1);
    expect(mounted.status.textContent).toBe('Press Ctrl+C or Cmd+C to copy the address.');
  });

  it('a registered address that holds template braces reaches the page percent-encoded, and the policy nonce is intact', async () => {
    const braces = 'http://127.0.0.1:8765/callback?x={{nonce}}{{clientName}}';
    await db.oAuthClient.update({ where: { clientId: CLIENT }, data: { redirectUris: [braces] } });
    const { post } = await consent(braces, pkce().challenge, {}, CHOSEN);
    const page = await post.text();
    expect(post.status).toBe(200);
    const nonce = parseHTML(page).document.querySelector('script')!.getAttribute('nonce')!;
    expect(post.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`);
    expect(page).toContain('x=%7B%7Bnonce%7D%7D%7B%7BclientName%7D%7D');
    expect(page).not.toContain('{{');
  });

  it('a request that asked for the page itself still shows the bare code, not an address', async () => {
    const { post } = await consent(LOOPBACK, pkce().challenge, { code_delivery: 'page' });
    expect(post.status).toBe(200);
    const shown = parseHTML(await post.text()).document.querySelector('#code')!.textContent!;
    expect(shown).toMatch(/^[0-9a-f]{16}\.[0-9a-f]{64}$/);
  });

  it('the bare-code page keeps its own words: Copy code, Code copied', async () => {
    const page = await (await consent(LOOPBACK, pkce().challenge, { code_delivery: 'page' })).post.text();
    expect(page).toContain('Code copied.');
    expect(page).toContain('Copy code');
    expect(page).not.toContain('Address copied.');
  });

  it('a request that asked for the page AND a forged box still shows the bare code, never the address', async () => {
    const { post } = await consent(LOOPBACK, pkce().challenge, { code_delivery: 'page' }, CHOSEN);
    expect(post.status).toBe(200);
    expect(parseHTML(await post.text()).document.querySelector('#code')!.textContent).toMatch(/^[0-9a-f]{16}\.[0-9a-f]{64}$/);
  });

  it('a denial with the box checked still denies: nothing is minted', async () => {
    const { post } = await consent(LOOPBACK, pkce().challenge, {}, { ...CHOSEN, decision: 'deny' });
    expect(post.status).toBe(302);
    expect(new URL(post.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
    expect(await db.authCode.count()).toBe(0);
  });
});
