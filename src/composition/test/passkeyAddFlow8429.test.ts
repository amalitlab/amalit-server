/**
 * amalit-server#8429 (cor:aut:040:02, cor:aut:040:09, cor:aut:040:07; sign-in never needs a passkey, cor:aut:030): the
 * add-a-passkey flow survives the email round trip, and every step ends in a result the person can act on.
 *
 * - A confirmation counts for its 10 minutes from Confirm, and the browser keeps its binding for that long plus one
 *   ceremony, however long the email took to arrive.
 * - Asking for a second link does not break the first one: either link confirms, in the browser that asked.
 * - A first-passkey start for a person who already has a passkey says so, to the person the confirmation proved.
 * - A bound ceremony can be finished again after a failed attempt, inside its own lifetime.
 * - The pages say what to do in plain words, offer the later-passkey path always, and carry the shared shell.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { softPasskey, insertSoftPasskey } from '../../modules/auth/test/softPasskey.js';

// The mail provider is replaced (a package, not a module): every message the server sends lands here.
const sent = vi.hoisted(() => [] as Array<{ to: string; subject: string; html: string; url: string }>);
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: async (m: { to: string; subject: string; html: string }) => {
      sent.push({ ...m, url: /href="([^"]+)"/.exec(m.html)?.[1]?.replace(/&amp;/g, '&') ?? '' });
      return { data: { id: 'test' }, error: null };
    } };
  },
}));

const { createServer } = await import('../server.js');
const { db } = await import('../../shared/integrations/db/client.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { ceremonySignInLinkContent } = await import('../../modules/auth/auth/email.js');
const { FRESH_SIGN_IN_MAX_AGE_SECONDS } = await import('../../modules/auth/lib/passkeys/freshSignIn.js');

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';
const realFetch = globalThis.fetch;
const h = (v: string) => createHash('sha256').update(v).digest('hex');
let server: Server | undefined;
let base: string;
let ana: string;

beforeEach(async () => {
  await cleanDb(db);
  sent.length = 0;
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('BASE_URL', 'https://api.example.test');
  vi.stubEnv('FRONTEND_URL', 'https://portal.example.test');
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'Amalit <no-reply@example.test>');
  ana = (await db.user.create({ data: { handle: 'flow-ana', email: 'ana@example.test', roles: [] } })).id;
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
  vi.unstubAllEnvs();
});

/** A tiny cookie jar: what a browser would hold after each response. */
class Jar {
  private c = new Map<string, string>();
  take(r: Response): this {
    for (const line of r.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const [name, ...v] = pair.split('=');
      const value = v.join('=');
      const maxAge = attrs.map((a) => a.trim()).find((a) => /^max-age=/i.test(a));
      if (value === '' || (maxAge && Number(maxAge.split('=')[1]) <= 0)) this.c.delete(name); else this.c.set(name, value);
    }
    return this;
  }
  get(name: string) { return this.c.get(name); }
  header() { return [...this.c].map(([k, v]) => `${k}=${v}`).join('; '); }
}

/** Max-Age (seconds) a response gives the named cookie, or undefined when it sets none. */
const maxAgeOf = (r: Response, name: string) => {
  const line = r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  const m = line && /max-age=(\d+)/i.exec(line);
  return m ? Number(m[1]) : undefined;
};

const postJson = (jar: Jar, path: string, body: unknown) => realFetch(`${base}${path}`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: jar.header() }, body: JSON.stringify(body ?? {}),
});

/** "Send link" from the register page: returns the emailed token. */
async function sendLink(jar: Jar, next = 'register'): Promise<string> {
  const before = sent.length;
  const r = await postJson(jar, '/passkeys/sign-in/email', { email: 'ana@example.test', next });
  expect(r.status).toBe(200);
  jar.take(r);
  expect(sent.length).toBe(before + 1);
  return new URL(sent[sent.length - 1].url).searchParams.get('token')!;
}

/** Open the emailed link and press Confirm, in the browser that holds `jar`. */
const confirmLink = async (jar: Jar, token: string) => {
  const r = await realFetch(`${base}/passkeys/sign-in/confirm`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, cookie: jar.header() },
    body: `token=${encodeURIComponent(token)}`,
  });
  jar.take(r);
  return r;
};

async function registerStart(jar: Jar) {
  const c = await postJson(jar, '/passkeys/register/challenge', {});
  expect(c.status).toBe(200);
  jar.take(c);
  const { ceremonyId } = await c.json() as { ceremonyId: string };
  const start = await postJson(jar, '/passkeys/register/start', { ceremonyId });
  return { ceremonyId, start };
}

describe('amalit-server#8429 the confirmation survives the email round trip', () => {
  it('Confirm renews the browser binding: 10 minutes from Confirm, plus one ceremony', async () => {
    const jar = new Jar();
    const token = await sendLink(jar);
    const ok = await confirmLink(jar, token);
    expect(ok.status).toBe(200);
    // The binding is renewed at Confirm, so a link opened late in its life still leaves the full 10 minutes.
    expect(maxAgeOf(ok, 'amalit_ceremony_browser')).toBe(FRESH_SIGN_IN_MAX_AGE_SECONDS + 300);
    const { start } = await registerStart(jar);
    expect(start.status).toBe(200);
  });

  it('a second "Send link" does not break the first: the first link still confirms in this browser, and the add proceeds', async () => {
    const jar = new Jar();
    const first = await sendLink(jar);
    const firstNonce = jar.get('amalit_ceremony_browser')!;
    await sendLink(jar); // the person did not see the first email and asked again
    expect(jar.get('amalit_ceremony_browser')).not.toBe(firstNonce); // every start mints a fresh binding
    const ok = await confirmLink(jar, first);
    expect(ok.status).toBe(200);
    // The browser now holds the binding the confirmed link was sent under.
    expect(h(jar.get('amalit_ceremony_browser')!)).toBe((await db.freshSignIn.findFirstOrThrow({ where: { confirmedAt: { not: null } } })).browserNonceHash);
    const { start } = await registerStart(jar);
    expect(start.status).toBe(200);
    expect((await start.json() as { account: { handle: string } }).account.handle).toBe('flow-ana');
  });

  it('the second link confirms too, and the earlier binding is not offered by another browser', async () => {
    const jar = new Jar();
    await sendLink(jar);
    const second = await sendLink(jar);
    expect((await confirmLink(jar, second)).status).toBe(200);
    const other = new Jar(); // a browser that never asked
    expect((await confirmLink(other, second)).status).toBe(403);
  });
});

describe('amalit-server#8429 a first-passkey start says why it was refused, to the person it proved', () => {
  it('an account that already has a passkey gets has-passkey, and the confirmation stays unspent', async () => {
    await insertSoftPasskey(db, ana, softPasskey(), { rpId: RP });
    const jar = new Jar();
    expect((await confirmLink(jar, await sendLink(jar))).status).toBe(200);
    const { start } = await registerStart(jar);
    expect(start.status).toBe(403);
    expect(await start.json()).toEqual({ error: 'has-passkey' });
    expect(await db.freshSignIn.count({ where: { consumedAt: { not: null } } })).toBe(0);
  });

  it('with no confirmation the refusal stays the uniform one', async () => {
    const { start } = await registerStart(new Jar());
    expect(start.status).toBe(403);
    expect(await start.json()).toEqual({ error: 'forbidden' });
  });
});

describe('amalit-server#8429 a failed creation can be retried inside the same ceremony', () => {
  it('a refused finish leaves the bound ceremony open; the same browser finishes it on the next attempt', async () => {
    const jar = new Jar();
    expect((await confirmLink(jar, await sendLink(jar))).status).toBe(200);
    const { ceremonyId, start } = await registerStart(jar);
    const opts = await start.json() as { publicKey: { challenge: string } };
    const key = softPasskey();
    const response = key.create({ rawChallenge: Buffer.from(opts.publicKey.challenge, 'base64url'), origin: ORIGIN, rpId: RP });
    const bad = await postJson(jar, '/passkeys/register/finish', { ceremonyId, response, label: '' });
    expect(bad.status).toBe(403);
    const again = await postJson(jar, '/passkeys/register/finish', { ceremonyId, response, label: 'Laptop' });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, kind: 'first' });
  });
});

describe('amalit-server#8429 the register page', () => {
  const page = async (q = '', cookie = '') => (await realFetch(`${base}/passkeys/register${q}`, { headers: cookie ? { cookie } : {} })).text();

  it('always offers the later-passkey path in neutral words, and never disables "Add my first passkey"', async () => {
    const html = await page();
    expect(html).toContain('Add another passkey using one you have');
    expect(html).not.toContain('Already have a passkey?');
    expect(html).toMatch(/<button id="add-first">Add my first passkey<\/button>/);
  });

  it('carries the expired-confirmation heading in place, and the minutes left while live', async () => {
    expect(await page()).toContain('Your confirmation has expired. Confirm again to continue');
    const jar = new Jar();
    expect((await confirmLink(jar, await sendLink(jar))).status).toBe(200);
    const live = await page('', jar.header());
    expect(live).toMatch(/id="minutes-left" data-seconds-left="(\d+)"/);
    expect(live).toMatch(/(10|9) minutes? left/);
    // The sign-in choices stay on the page, hidden, so an expiry can show them again in place.
    expect(live).toContain('action="/passkeys/sign-in/github/start"');
  });

  it('Cancel returns to a fixed list of places only; anything else is ignored', async () => {
    expect(await page('?return=account')).toContain('href="https://portal.example.test/app/account"');
    expect(await page('?return=account')).toContain('name="next" value="register-account"');
    expect(await page('?return=action')).toContain('Close this tab');
    const odd = await page('?return=https://evil.example/x');
    expect(odd).not.toContain('evil.example');
    expect(odd).toContain('name="next" value="register"');
  });

  it('carries the shared shell: the application name on every ceremony page', async () => {
    for (const path of ['/passkeys/register', '/passkeys/window/end', '/passkeys/revoke', '/passkeys/sign-in/confirm']) {
      expect(await (await realFetch(`${base}${path}`)).text(), path).toMatch(/<header class="brand"[^>]*>[\s\S]*Amalit[\s\S]*<\/header>/);
    }
  });
});

describe('amalit-server#8429 the confirm page and the email say what happens in plain words', () => {
  it('the confirm page names the step it leads back to, keeps the same-browser and never-share warnings', async () => {
    const jar = new Jar();
    const token = await sendLink(jar);
    const html = await (await realFetch(`${base}/passkeys/sign-in/email/verify?token=${token}`, { headers: { cookie: jar.header() } })).text();
    expect(html).toContain('Confirm this is your email, then add your passkey');
    expect(html).not.toContain('It does not sign you in');
    expect(html).not.toContain('the passkey page in this browser');
    expect(html).toContain('same browser');
    expect(html).toContain("Never share this page's address");
  });

  it('the email says what the link is for, in the same words', async () => {
    const jar = new Jar();
    await sendLink(jar);
    expect(sent[0]).toMatchObject({ to: 'ana@example.test', subject: 'Confirm this is your email, then add your passkey' });
    expect(sent[0].html).toContain('same browser');
    const mail = ceremonySignInLinkContent('https://api.example.test/x', 'register');
    expect(mail.subject).toBe(sent[0].subject);
    expect(mail.html).not.toContain('does not sign you in');
    expect(mail.html).toContain('same browser');
  });

  // #8640 BLIND F1: each leg's pages name its own next step. (An email leg is never started for removing a passkey: that step
  // takes no email confirmation, and the email start refuses it; freshSignInRequestedStepRoutes.test.ts.)
  it('a window leg says "end your first passkey\'s cooling-off window", never "add your passkey"', async () => {
    const jar = new Jar();
    const token = await sendLink(jar, 'window');
    expect(sent[0].subject).toBe("Confirm this is your email, then end your first passkey's cooling-off window");
    const verify = await (await realFetch(`${base}/passkeys/sign-in/email/verify?token=${token}`, { headers: { cookie: jar.header() } })).text();
    expect(verify).toMatch(/then end your first passkey(&#39;|&#x27;|')s cooling-off window/);
    expect(verify).not.toContain('add your passkey');
  });

  // #8640 BLIND F3: a refused confirm does not forget the earlier binding.
  it('a refused confirm keeps the earlier binding, so the first link still confirms afterwards', async () => {
    const jar = new Jar();
    const first = await sendLink(jar);
    await sendLink(jar);
    const bad = await confirmLink(jar, 'A'.repeat(43));
    expect(bad.status).toBe(403);
    expect((await confirmLink(jar, first)).status).toBe(200);
  });

  // #8640 UX 2: the countdown is a timer outside the confirmation's live region.
  it('the minutes-left countdown is not inside a status region', async () => {
    const jar = new Jar();
    expect((await confirmLink(jar, await sendLink(jar))).status).toBe(200);
    const html = await (await realFetch(`${base}/passkeys/register`, { headers: { cookie: jar.header() } })).text();
    expect(html).toMatch(/<span role="status">[^]*?<\/span> <span id="minutes-left" data-seconds-left="\d+" role="timer">/);
  });
});
