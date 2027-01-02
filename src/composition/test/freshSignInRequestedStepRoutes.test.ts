/**
 * cor:aut:030:01, cor:aut:040:09 (hadron-internal#302): the start routes decide the step a leg is for, from the `next` page the
 * request names, and store it with the leg: the email leg at once, an IdP leg through its pending login state to the callback.
 * No `next` is a leg for no step; a `next` the server does not know or does not serve is refused at the start, never stored as
 * the default page's step. The pages that peek see only a confirmation of their own step. The email start also refuses `next`
 * revoke, with the unknown-`next` answer: removing a passkey takes no email confirmation.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The mail provider's client is the one thing stubbed: the route and the mail text run for real. */
const sent = vi.hoisted(() => [] as Array<{ to: string; subject: string; words: string }>);
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (m: { to: string | string[]; subject: string; html: string }) => {
        sent.push({ to: String(m.to), subject: m.subject, words: m.html.replace(/href="[^"]*"/g, '') });
        return { data: { id: 'sent' }, error: null };
      },
    };
  },
}));

const { createServer } = await import('../server.js');
const { db } = await import('../../shared/integrations/db/client.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { claimPendingLoginState, createPendingLoginState } = await import('../../modules/auth/auth/pendingLoginState.js');
const { NEXT_PAGE_STEP, CEREMONY_NEXT_PAGES } = await import('../../modules/auth/api/freshSignInRoutes.js');
const { FRESH_SIGN_IN_PURPOSES } = await import('../../modules/auth/lib/passkeys/freshSignIn.js');

const ORIGIN = 'https://sign.example.test';
const h = (v: string) => createHash('sha256').update(v).digest('hex');
const realFetch = globalThis.fetch;
let server: Server | undefined;
let base: string;
let alice: string;

async function boot() {
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  await cleanDb(db);
  sent.length = 0;
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('GITHUB_ORG', '');
  vi.stubEnv('BASE_URL', 'https://api.example.test');
  vi.stubEnv('RESEND_API_KEY', 're_test_302');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gh-token' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 4242, login: 'octo-alice', name: 'Alice', avatar_url: 'https://a.example/x.png' });
    return realFetch(input, init);
  });
  alice = (await db.user.create({
    data: { handle: 'step-alice', email: 'alice@example.test', githubId: 4242, githubUsername: 'octo-alice', roles: [] },
  })).id;
  await boot();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const cookieNamed = (r: Response, name: string) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0] ?? '';

/** Start a GitHub leg with `next` as the form sends it (absent when undefined). */
const startGithub = (next?: string) => realFetch(`${base}/passkeys/sign-in/github/start`, {
  method: 'POST', redirect: 'manual', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
  body: next === undefined ? '' : `next=${encodeURIComponent(next)}`,
});
/** Start an email leg with `next` as the page's script sends it (JSON; absent when undefined). */
const startEmail = (next?: unknown) => realFetch(`${base}/passkeys/sign-in/email`, {
  method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
  body: JSON.stringify(next === undefined ? { email: 'alice@example.test' } : { email: 'alice@example.test', next }),
});

/** A GitHub leg started from `next`, through the real callback and confirmed in the same browser; its browser cookie. */
async function githubLeg(next: string | undefined): Promise<string> {
  const start = await startGithub(next);
  expect(start.status).toBe(303);
  const browser = cookieNamed(start, 'amalit_ceremony_browser');
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const cb = await realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual' });
  expect(cb.status).toBe(303);
  const ok = await realFetch(`${base}/passkeys/sign-in/confirm`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, cookie: `${browser}; ${cookieNamed(cb, 'amalit_ceremony_leg')}` },
    body: '',
  });
  expect(ok.status).toBe(200);
  return browser;
}

describe('the step comes from the page that started the leg', () => {
  it('every page names a step, and the connect and disconnect pages name their own provider', () => {
    expect(Object.keys(NEXT_PAGE_STEP).sort()).toEqual(Object.keys(CEREMONY_NEXT_PAGES).sort());
    for (const [page, step] of Object.entries(NEXT_PAGE_STEP)) {
      const m = /^(connect|disconnect)-(\w+)$/.exec(page);
      if (m) expect(step).toBe(`${m[1]}:${m[2]}`);
    }
    expect(NEXT_PAGE_STEP).toMatchObject({ register: 'register', 'sign-in': 'register', window: 'end-window', revoke: 'revoke' });
  });

  it.each([
    ['revoke', 'revoke'], ['window', 'end-window'], ['register-account', 'register'], ['connect-google', 'connect:google'],
    ['disconnect-github', 'disconnect:github'],
  ] as const)('a GitHub leg from %s records a row for %s, carried on the pending state to the callback', async (next, step) => {
    const start = await startGithub(next);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    expect(await db.pendingLoginState.findUniqueOrThrow({ where: { state } })).toMatchObject({ ceremonyStep: step });
    await realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual' });
    expect(await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } })).toMatchObject({ method: 'github', requestedFor: step });
  });

  it.each(Object.keys(CEREMONY_NEXT_PAGES).filter((p) => p !== 'revoke'))('an email leg from %s records a row for its step', async (next) => {
    expect((await startEmail(next)).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } }))
      .toMatchObject({ method: 'email', requestedFor: NEXT_PAGE_STEP[next as keyof typeof NEXT_PAGE_STEP] });
  });
});

describe('an email leg is not started for removing a passkey', () => {
  const answer = async (r: Response) => ({
    status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), body: await r.text(),
    cookies: r.headers.getSetCookie(),
  });

  it('the email start with next revoke gets the answer an unknown next gets; no cookie, no email, no row', async () => {
    const unknown = await answer(await startEmail('no-such-page'));
    const revoke = await answer(await startEmail('revoke'));
    expect(revoke).toEqual(unknown);
    expect(revoke).toMatchObject({ status: 403, body: '{"error":"forbidden"}', cookies: [] });
    expect(sent).toEqual([]);
    expect(await db.freshSignIn.count()).toBe(0);
  });

  it('it is refused before the sending limits, as an unknown next is: refusals spend none of the address\'s sends', async () => {
    for (let i = 0; i < 12; i++) expect((await startEmail('revoke')).status, `attempt ${i + 1}`).toBe(403);
    expect((await startEmail('window')).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('a GitHub leg with next revoke still starts and records a row for revoke', async () => {
    const start = await startGithub('revoke');
    expect(start.status).toBe(303);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    await realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual' });
    expect(await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } })).toMatchObject({ method: 'github', requestedFor: 'revoke' });
  });
});

describe('no next is a leg for no step', () => {
  it('a GitHub leg records a row with no step and leaves no next page behind', async () => {
    const start = await startGithub();
    expect(start.status).toBe(303);
    expect(start.headers.getSetCookie().some((c) => /^amalit_ceremony_next=;/.test(c))).toBe(true);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    expect((await db.pendingLoginState.findUniqueOrThrow({ where: { state } })).ceremonyStep).toBeNull();
    await realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual' });
    expect((await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } })).requestedFor).toBeNull();
  });

  it.each([['absent', undefined], ['null', null]])('an email leg with next %s records a row with no step, worded as a plain confirmation', async (_n, next) => {
    expect((await startEmail(next)).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe('Confirm this is your email');
    expect(sent[0].words).not.toMatch(/passkey|so that you can/);
    expect((await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } })).requestedFor).toBeNull();
  });
});

describe('a next the server does not know or does not serve is refused at the start, and nothing is stored', () => {
  const unknown = ['connect:google', 'connect-*', 'Register', 'connect-facebook', '__proto__', 'toString', ''];

  it.each(unknown)('a GitHub start with next %j', async (next) => {
    const r = await startGithub(next);
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('{"error":"forbidden"}');
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(await db.pendingLoginState.count()).toBe(0);
  });

  it.each([...unknown, 7, ['register'], { register: true }])('an email start with next %j, the same answer whoever the address is', async (next) => {
    const r = await startEmail(next);
    expect(r.status).toBe(403);
    expect(await r.text()).toBe('{"error":"forbidden"}');
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(sent).toEqual([]);
    expect(await db.freshSignIn.count()).toBe(0);
  });

  it('a page that exists but is not served now (passkey registration off, the legs on their own switch) is refused, not stored as a registration', async () => {
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    vi.stubEnv('FRESH_SIGN_IN_ENABLED', 'true');
    await new Promise((resolve) => server!.close(resolve));
    await boot();
    for (const next of ['register', 'revoke', 'window']) {
      expect((await startGithub(next)).status, next).toBe(403);
      expect((await startEmail(next)).status, next).toBe(403);
    }
    expect(await db.pendingLoginState.count()).toBe(0);
    expect(await db.freshSignIn.count()).toBe(0);
    // The pages that are served still start.
    expect((await startGithub('connect-google')).status).toBe(303);
  });
});

describe('the pending login state holds the step', () => {
  it('carries it from create to claim for each provider, and the database refuses a step on a state that is no leg, or outside the set', async () => {
    const hash = h('browser');
    await createPendingLoginState('s-gh', { provider: 'github', data: { redirect: '/', ceremonyNonceHash: hash, ceremonyStep: 'revoke' } });
    await createPendingLoginState('s-go', { provider: 'google', data: { redirect: '/', ceremonyNonceHash: hash, ceremonyStep: 'connect:google', providerNonceHash: h('n') } });
    await createPendingLoginState('s-ap', { provider: 'apple', data: { redirect: '/', ceremonyNonceHash: hash, providerNonceHash: h('m') } });
    expect(await claimPendingLoginState('s-gh', 'github')).toMatchObject({ ok: true, pending: { ceremonyStep: 'revoke' } });
    expect(await claimPendingLoginState('s-go', 'google')).toMatchObject({ ok: true, pending: { ceremonyStep: 'connect:google' } });
    const apple = await claimPendingLoginState('s-ap', 'apple');
    expect(apple.ok && apple.pending.ceremonyStep).toBeUndefined();
    await expect(db.$executeRaw`INSERT INTO pending_login_states (state, provider, redirect, ceremony_step, expires_at)
      VALUES ('s-x', 'github', '/', 'register', now() + interval '5 minutes')`).rejects.toThrow(/chk_pending_login_ceremony_step/);
    await expect(db.$executeRaw`INSERT INTO pending_login_states (state, provider, redirect, ceremony_nonce_hash, ceremony_step, expires_at)
      VALUES ('s-y', 'github', '/', ${hash}, 'connect:*', now() + interval '5 minutes')`).rejects.toThrow(/chk_pending_login_ceremony_step/);
  });
  it('the database takes every step on a pending leg', async () => {
    for (const step of FRESH_SIGN_IN_PURPOSES) {
      await db.$executeRaw`INSERT INTO pending_login_states (state, provider, redirect, ceremony_nonce_hash, ceremony_step, expires_at)
        VALUES (${`s-${step}`}, 'github', '/', ${h('browser')}, ${step}, now() + interval '5 minutes')`;
    }
    expect(await db.pendingLoginState.count({ where: { ceremonyStep: { not: null } } })).toBe(FRESH_SIGN_IN_PURPOSES.length);
  });
});

describe('the cross-step attempt over HTTP', () => {
  it('a sign-in confirmed for registration is not offered to remove a passkey or a sign-in, and still shows on the register page', async () => {
    const browser = await githubLeg('register');
    const revoke = await (await realFetch(`${base}/passkeys/revoke`, { headers: { cookie: browser } })).text();
    expect(revoke).not.toContain('Confirmed with GitHub');
    const remove = await (await realFetch(`${base}/passkeys/sign-ins/disconnect/github?account=${alice}`, { headers: { cookie: browser } })).text();
    expect(remove).toContain("Confirm it's you first");
    expect(remove).not.toContain('@step-alice');
    const register = await (await realFetch(`${base}/passkeys/register`, { headers: { cookie: browser } })).text();
    expect(register).toContain('Confirmed with GitHub');
    expect((await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } })).consumedAt).toBeNull();
  });

  it('a sign-in with no step is offered to no page', async () => {
    const browser = await githubLeg(undefined);
    for (const page of ['/passkeys/register', '/passkeys/revoke']) {
      expect(await (await realFetch(`${base}${page}`, { headers: { cookie: browser } })).text(), page).not.toContain('Confirmed with GitHub');
    }
  });
});
