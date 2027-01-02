/**
 * amalit-server#9063 (S0 of #9060): the fresh sign-in legs (cor:aut:040:09) are served when passkey registration is on OR
 * their own switch `FRESH_SIGN_IN_ENABLED` is, and the own switch serves the legs and nothing else. Real HTTP, over the four
 * cells of the two switches, with GitHub's two HTTP calls stubbed and the mail send stubbed.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The mail provider's client is the one thing stubbed: the route and the mail text run for real. */
const sent = vi.hoisted(() => [] as Array<{ to: string; subject: string; html: string; url: string; words: string }>);
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (m: { to: string | string[]; subject: string; html: string }) => {
        const url = /href="([^"]+)"/.exec(m.html)?.[1] ?? '';
        sent.push({ to: String(m.to), subject: m.subject, html: m.html, url, words: m.html.replace(/href="[^"]*"/g, '') });
        return { data: { id: 'sent' }, error: null };
      },
    };
  },
}));

const { createServer } = await import('../server.js');
const { db } = await import('../../shared/integrations/db/client.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const { recordIdpSignIn } = await import('../../modules/auth/lib/passkeys/freshSignIn.js');
const { PASSKEY_SIGN_IN_PATH } = await import('../../modules/auth/api/passkeySignInRoutes.js');
const { PASSKEY_END_WINDOW_PATH, PASSKEY_REGISTER_CHALLENGE_PATH } = await import('../../modules/auth/api/passkeyCeremonyRoutes.js');

const ORIGIN = 'https://sign.example.test';
const h = (v: string) => createHash('sha256').update(v).digest('hex');
const realFetch = globalThis.fetch;
let server: Server | undefined;
let base = '';
let alice = '';

/** The four cells: registration (which needs signing) and the legs' own switch. */
const CELLS = [
  { registration: false, own: false },
  { registration: false, own: true },
  { registration: true, own: false },
  { registration: true, own: true },
] as const;

function setSwitches(s: { registration: boolean; own: boolean; signing?: boolean }) {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', (s.signing ?? s.registration) ? 'true' : undefined);
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', s.registration ? 'true' : undefined);
  vi.stubEnv('FRESH_SIGN_IN_ENABLED', s.own ? 'true' : undefined);
}

async function boot() {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  await cleanDb(db);
  sent.length = 0;
  vi.stubEnv('RESEND_API_KEY', 're_test_9063');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('GITHUB_ORG', '');
  vi.stubEnv('BASE_URL', 'https://api.example.test');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gh-token' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 4242, login: 'octo-alice', name: 'Alice', avatar_url: 'https://a.example/x.png' });
    return realFetch(input, init);
  });
  alice = (await db.user.create({ data: { handle: 'fsi9063-alice', githubId: 4242, githubUsername: 'octo-alice', email: 'alice@example.test', roles: [] } })).id;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const cookieOf = (r: Response) => (r.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
const legOf = (r: Response) => /amalit_ceremony_leg=([A-Za-z0-9_-]{43})/.exec(r.headers.get('set-cookie') ?? '')![1];

/** Start a GitHub leg from a page that asked for `next`; the browser's cookie and the state the IdP echoes back. */
async function startGithub(next?: string) {
  const r = await realFetch(`${base}/passkeys/sign-in/github/start`, {
    method: 'POST', redirect: 'manual',
    headers: { origin: ORIGIN, ...(next ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    ...(next ? { body: `next=${next}` } : {}),
  });
  if (r.status !== 303) return { status: r.status, cookie: '', browser: '', state: '' };
  // Everything the start sets that the browser sends back (the binding, and the page it came from when one is served).
  const jar = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, cookie: jar, browser: cookieOf(r), state: new URL(r.headers.get('location')!).searchParams.get('state')! };
}
const callback = (state: string) => realFetch(`${base}/auth/github/callback?code=gh-code&state=${state}`, { redirect: 'manual' });
const confirm = (leg: string, cookie: string, extraCookie = '') => realFetch(`${base}/passkeys/sign-in/confirm`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, cookie: [cookie, `amalit_ceremony_leg=${leg}`, extraCookie].filter(Boolean).join('; ') },
  body: '',
});
const status = async (method: 'GET' | 'POST', path: string) =>
  (await realFetch(`${base}${path}`, { method, redirect: 'manual', headers: { origin: ORIGIN, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) })).status;
/** Everything the passkey steps and the passkey sign-in mount, with registration on. */
const PASSKEY_STEP_ROUTES: Array<['GET' | 'POST', string]> = [
  ['POST', PASSKEY_REGISTER_CHALLENGE_PATH], ['POST', '/passkeys/register/start'], ['POST', '/passkeys/revoke/start'],
  ['POST', PASSKEY_END_WINDOW_PATH], ['POST', '/passkeys/window/preview'], ['GET', PASSKEY_SIGN_IN_PATH],
];

describe('the four cells of the two switches', () => {
  it.each(CELLS)('registration=$registration own=$own: the legs are served exactly when either is on', async (cell) => {
    setSwitches(cell);
    await boot();
    const served = cell.registration || cell.own;
    expect((await startGithub()).status).toBe(served ? 303 : 404);
    expect(await status('GET', '/passkeys/sign-in/confirm')).toBe(served ? 200 : 404);
    expect(await status('GET', '/passkeys/sign-in/email/verify')).toBe(served ? 400 : 404);
    expect(await status('POST', '/passkeys/sign-in/email')).toBe(served ? 400 : 404);
  });

  it.each(CELLS)('registration=$registration own=$own: the passkey steps are mounted exactly when registration is on', async (cell) => {
    setSwitches(cell);
    await boot();
    for (const [method, path] of PASSKEY_STEP_ROUTES) {
      const code = await status(method, path);
      if (cell.registration) expect(code, `${method} ${path}`).not.toBe(404);
      else expect(code, `${method} ${path}`).toBe(404);
    }
  });

  it('the own switch is on while signing is on and registration is off: the legs are served, the passkey steps are not', async () => {
    setSwitches({ registration: false, own: true, signing: true });
    await boot();
    expect((await startGithub()).status).toBe(303);
    for (const [method, path] of PASSKEY_STEP_ROUTES) expect(await status(method, path), `${method} ${path}`).toBe(404);
  });

  it.each(['TRUE', '1', 'yes', 'false', ' true', ''])('only the exact lowercase value true turns the own switch on (%j)', async (value) => {
    setSwitches({ registration: false, own: false });
    vi.stubEnv('FRESH_SIGN_IN_ENABLED', value);
    await boot();
    expect((await startGithub()).status).toBe(404);
  });
});

describe('registration off, the own switch on: a leg runs end to end and serves nothing else', () => {
  beforeEach(async () => { setSwitches({ registration: false, own: true }); await boot(); });

  it('the callback records the leg, the same browser confirms it, and the page leads to no passkey page', async () => {
    // hadron-internal#302: a leg from a passkey page that is not served is refused at the start; a leg for no step still runs.
    expect((await startGithub('revoke')).status).toBe(403);
    const s = await startGithub();
    const cb = await callback(s.state);
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe('/passkeys/sign-in/confirm');
    const leg = legOf(cb);
    const form = await realFetch(`${base}/passkeys/sign-in/confirm`);
    expect(form.status).toBe(200);
    const formHtml = await form.text();
    expect(formHtml).not.toMatch(/add your passkey|remove a passkey|cooling-off|href="\/passkeys/);
    const ok = await confirm(leg, s.cookie);
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html).toContain('Go back to the page that asked you to confirm');
    expect(html).not.toMatch(/add your passkey|remove a passkey|cooling-off|href="\/passkeys/);
    // The `next` cookie names no page that is not served.
    expect(ok.headers.get('set-cookie') ?? '').not.toContain('amalit_ceremony_next');
    const row = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    expect(row).toMatchObject({ method: 'github', browserNonceHash: h(s.browser.split('=')[1]) });
    expect(row.confirmedAt).not.toBeNull();
    expect(row.consumedAt).toBeNull();
  });

  it('a confirmed fresh sign-in completes no passkey step: every passkey path answers 404 and the row stays unspent', async () => {
    expect((await startGithub('register')).status).toBe(403); // hadron-internal#302: not served, so refused
    const s = await startGithub();
    const leg = legOf(await callback(s.state));
    expect((await confirm(leg, s.cookie)).status).toBe(200);
    for (const [method, path] of PASSKEY_STEP_ROUTES) {
      const r = await realFetch(`${base}${path}`, { method, headers: { origin: ORIGIN, cookie: s.cookie, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    const row = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    expect(row.confirmedAt).not.toBeNull();
    expect(row.consumedAt).toBeNull();
    expect(row.consumedFor).toBeNull();
    expect(await db.passkeyCredential.count()).toBe(0);
  });

  it('a refused confirm names no step and links to no page', async () => {
    const s = await startGithub();
    expect(s.status).toBe(303);
    await callback(s.state);
    const bad = await confirm('x'.repeat(43), s.cookie);
    expect(bad.status).toBe(403);
    const html = await bad.text();
    expect(html).toContain("This link can't be used");
    expect(html).not.toMatch(/href="\/passkeys/);
    expect(html).not.toContain('Confirm again');
  });

  it('the email leg emails a link that names no passkey step; a passkey page that is not served is refused (hadron-internal#302)', async () => {
    const refused = await realFetch(`${base}/passkeys/sign-in/email`, {
      method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.test', next: 'revoke' }),
    });
    expect(refused.status).toBe(403);
    expect(sent).toHaveLength(0);
    const r = await realFetch(`${base}/passkeys/sign-in/email`, {
      method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.test' }),
    });
    expect(r.status).toBe(200);
    expect(sent).toHaveLength(1);
    // The words the mail sends (the link itself carries the route's own path).
    expect(sent[0].subject).toBe('Confirm this is your email');
    expect(sent[0].words).not.toMatch(/passkey|so that you can/);
    const token = new URL(sent[0].url).searchParams.get('token')!;
    const verify = await realFetch(`${base}/passkeys/sign-in/email/verify?token=${token}`);
    expect(verify.status).toBe(200);
    const page = await verify.text();
    expect(page).toContain('Confirm this is your email');
    expect(page).not.toMatch(/add your passkey|remove a passkey|cooling-off|href="\/passkeys/);
  });

  it('serverInfo reports no passkey field and no passkey URL: only what is served', async () => {
    const headers = { authorization: `Bearer ${await signJwt({ sub: alice, roles: [] })}`, 'content-type': 'application/json' };
    const ok = await (await realFetch(`${base}/graphql`, { method: 'POST', headers, body: JSON.stringify({ query: '{ serverInfo { version baseUrl } }' }) })).json() as any;
    expect(Object.keys(ok.data.serverInfo)).toEqual(['version', 'baseUrl']);
    for (const field of ['passkeyRegistration', 'passkeyRevokeUrl', 'signing']) {
      const r = await realFetch(`${base}/graphql`, { method: 'POST', headers, body: JSON.stringify({ query: `{ serverInfo { ${field} } }` }) });
      expect(r.status, field).toBe(400);
    }
  });

  it('the expiry sweep runs from a leg start under the own switch alone', async () => {
    const old = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: h('old'), requestedFor: 'register' });
    expect(old.legId).toBeTruthy();
    // The row's own guard keeps `created_at` fixed; age it the way the lib tests do, with the guard bypassed in one transaction.
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      await tx.$executeRaw`UPDATE fresh_sign_ins SET created_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '25 hours'`;
    });
    expect(await db.freshSignIn.count()).toBe(1);
    expect((await startGithub()).status).toBe(303);
    expect(await db.freshSignIn.count()).toBe(0);
  });
});

describe('a state minted while a switch was on must not complete after the legs stop being served', () => {
  it('own switch only: turned off between start and callback, the callback records nothing', async () => {
    setSwitches({ registration: false, own: true });
    await boot();
    const s = await startGithub();
    vi.stubEnv('FRESH_SIGN_IN_ENABLED', undefined);
    const cb = await callback(s.state);
    expect(cb.status).toBe(403);
    expect(await cb.text()).not.toMatch(/href="\/passkeys/);
    expect(await db.freshSignIn.count()).toBe(0);
  });

  it('registration only: turned off between start and callback, the callback records nothing (as today)', async () => {
    setSwitches({ registration: true, own: false });
    await boot();
    const s = await startGithub();
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    expect((await callback(s.state)).status).toBe(403);
    expect(await db.freshSignIn.count()).toBe(0);
  });

  it('both on: turning one off leaves the legs served, turning both off refuses', async () => {
    setSwitches({ registration: true, own: true });
    await boot();
    const a = await startGithub();
    vi.stubEnv('FRESH_SIGN_IN_ENABLED', undefined);
    expect((await callback(a.state)).status).toBe(303);
    const b = await startGithub();
    vi.stubEnv('FRESH_SIGN_IN_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    expect((await callback(b.state)).status).toBe(303);
    const c = await startGithub();
    vi.stubEnv('FRESH_SIGN_IN_ENABLED', undefined);
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    expect((await callback(c.state)).status).toBe(403);
    expect(await db.freshSignIn.count()).toBe(2);
  });
});

describe('registration on: what the legs say and link to is unchanged', () => {
  it.each([[false], [true]])('the confirm page leads on to the passkey step named by `next` (own=%s)', async (own) => {
    setSwitches({ registration: true, own });
    await boot();
    const s = await startGithub('revoke');
    const leg = legOf(await callback(s.state));
    const ok = await confirm(leg, s.cookie);
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html).toContain('Now remove a passkey, in this browser, within the next 10 minutes.');
    expect(html).toContain('href="/passkeys/revoke"');
    expect(ok.headers.get('set-cookie') ?? '').toContain('amalit_ceremony_next=revoke');
  });

  it('an unknown `next` still falls back to the register page, and a refusal still links back to it', async () => {
    setSwitches({ registration: true, own: false });
    await boot();
    const s = await startGithub('nowhere');
    await callback(s.state);
    const bad = await confirm('y'.repeat(43), s.cookie);
    expect(bad.status).toBe(403);
    expect(await bad.text()).toContain('href="/passkeys/register"');
  });

  it('the email leg names the step as before', async () => {
    setSwitches({ registration: true, own: false });
    await boot();
    await realFetch(`${base}/passkeys/sign-in/email`, {
      method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'alice@example.test', next: 'window' }),
    });
    expect(sent.map((m) => m.subject)).toEqual(["Confirm this is your email, then end your first passkey's cooling-off window"]);
  });
});
