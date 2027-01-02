/**
 * amalit-server#9920 (cor:aut:040:09, QATQ = A): "Confirm with Google" on the passkey-step sign-in leg. Google has no re-authentication
 * request (it documents neither `max_age` nor `auth_time` for one), so the leg asks for the account chooser (`prompt=select_account`)
 * and the person picking a Google account counts as fresh, as for GitHub and Apple. What the leg keeps, each pinned below and red
 * against a mutant that removes it: the browser binding, the leg's own state and nonce, the match by Google's id only, single use,
 * the 10 minutes. The callback is driven through the REAL code with a stubbed, verified ID token (no mock of any check).
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { confirmFreshSignIn, consumeFreshSignIn, FRESH_SIGN_IN_MAX_AGE_SECONDS } from '../../modules/auth/lib/passkeys/freshSignIn.js';
import { CEREMONY_NEXT_PAGES, UNLINKED_TEXT } from '../../modules/auth/api/freshSignInRoutes.js';

const { createServer } = await import('../server.js');
const { db } = await import('../../shared/integrations/db/client.js');
const { cleanDb } = await import('../../shared/test/helpers.js');

const ORIGIN = 'https://sign.example.test';
const h = (v: string) => createHash('sha256').update(v).digest('hex');
const realFetch = globalThis.fetch;
let server: Server | undefined;
let base: string;
/** The GitHub identity the stubbed API returns for the next callback. */
/** Locally generated IdP signing keys, served as each provider's JWKS by the fetch stub. */
const idp = {} as Record<'google' | 'apple', { key: CryptoKey; jwk: JWK }>;
/** The ID-token claims the stubbed provider returns for the next callback (`auth_time: undefined` omits it). */
let claims: Record<'google' | 'apple', Record<string, unknown>> = { google: {}, apple: {} };
let applePem = '';
const nowS = () => Math.floor(Date.now() / 1000);

async function idToken(provider: 'google' | 'apple') {
  const { auth_time, ...rest } = claims[provider];
  return new SignJWT({ ...rest, ...(auth_time === undefined ? {} : { auth_time }) })
    .setProtectedHeader({ alg: provider === 'google' ? 'RS256' : 'ES256', kid: `${provider}-kid` })
    .setIssuer(provider === 'google' ? 'https://accounts.google.com' : 'https://appleid.apple.com')
    .setAudience(provider === 'google' ? 'google-client' : 'apple-client')
    .setIssuedAt().setExpirationTime('5m')
    .sign(idp[provider].key);
}

beforeAll(async () => {
  for (const [provider, alg] of [['google', 'RS256'], ['apple', 'ES256']] as const) {
    const pair = await generateKeyPair(alg, { extractable: true });
    idp[provider] = { key: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid: `${provider}-kid`, alg, use: 'sig' } };
  }
  // Apple's client-secret JWT is signed with the team's .p8 key; any ES256 key serves for the stubbed token call.
  applePem = await exportPKCS8((await generateKeyPair('ES256', { extractable: true })).privateKey);
});

let ghIdentity = { id: 4242, login: 'octo-alice', name: 'Alice', avatar_url: 'https://a.example/x.png' };

async function boot() {
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('GITHUB_ORG', '');
  vi.stubEnv('BASE_URL', 'https://api.example.test');
  vi.stubEnv('GOOGLE_CLIENT_ID', 'google-client');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-secret');
  vi.stubEnv('APPLE_CLIENT_ID', 'apple-client');
  vi.stubEnv('APPLE_TEAM_ID', 'TEAM123456');
  vi.stubEnv('APPLE_KEY_ID', 'KEY1234567');
  vi.stubEnv('APPLE_PRIVATE_KEY', applePem);
  claims = { google: {}, apple: {} };
  ghIdentity = { id: 4242, login: 'octo-alice', name: 'Alice', avatar_url: 'https://a.example/x.png' };
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gh-token' });
    if (url === 'https://api.github.com/user') return Response.json(ghIdentity);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ id_token: await idToken('google') });
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [idp.google.jwk] });
    if (url === 'https://appleid.apple.com/auth/token') return Response.json({ id_token: await idToken('apple') });
    if (url === 'https://appleid.apple.com/auth/keys') return Response.json({ keys: [idp.apple.jwk] });
    return realFetch(input, init);
  });
  await boot();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const cookieOf = (r: Response) => (r.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

const UNLINKED = "This Google account isn't connected to your account. Choose the one that is, or confirm in another way.";
const jarOf = (...rs: Response[]) => { const m = new Map<string, string>(); for (const r of rs) for (const c of r.headers.getSetCookie()) { const [k, ...v] = c.split(';')[0]!.split('='); if (k) m.set(k, v.join('=')); } return m; };
const cookieHeader = (m: Map<string, string>) => [...m].filter(([, v]) => v !== '').map(([k, v]) => `${k}=${v}`).join('; ');
const text = async (r: Response) => (await r.text()).replace(/&#39;|&apos;/g, "'");

/** Start a Google leg for `next`, have Google answer with `sub` and the given extra claims, and finish the callback. */
async function googleLeg(next: string, sub: string, extra: Record<string, unknown> = {}, over: { state?: string } = {}) {
  const start = await realFetch(`${base}/passkeys/sign-in/google/start`, { method: 'POST', redirect: 'manual',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: `next=${next}` });
  expect(start.status).toBe(303);
  const authorize = new URL(start.headers.get('location')!);
  const state = authorize.searchParams.get('state')!;
  claims.google = { sub, email: `${sub}@example.test`, email_verified: true, nonce: authorize.searchParams.get('nonce')!, ...extra };
  const cb = await realFetch(`${base}/auth/google/callback?code=c&state=${over.state ?? state}`, { redirect: 'manual' });
  return { start, authorize, state, cb, jar: jarOf(start, cb) };
}
const confirm = (jar: Map<string, string>) => realFetch(`${base}/passkeys/sign-in/confirm`, { method: 'POST', redirect: 'manual',
  headers: { origin: ORIGIN, cookie: cookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
const mk = (data: Record<string, unknown>) => db.user.create({ data: { handle: `g9920-${Math.random().toString(36).slice(2, 8)}`, roles: [], ...data } });

describe('#9920 the Google leg asks for the account chooser, not for a re-authentication', () => {
  it('sends prompt=select_account and no max_age, with its own state and nonce', async () => {
    const { authorize } = await googleLeg('register', 'g-anyone');
    expect(authorize.searchParams.get('prompt')).toBe('select_account');
    expect(authorize.searchParams.has('max_age')).toBe(false);
    expect(authorize.searchParams.get('state')).toMatch(/^[0-9a-f]{32}$/);
    expect(authorize.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('#9920 every step on the leg: a linked Google account reaches Confirm whatever auth_time says; an unlinked one stops at the lookup', () => {
  // The 12 `next` values are the steps (remove a passkey, end the waiting period, register, add or remove a sign-in, ...): the leg is the same for all.
  const steps = Object.keys(CEREMONY_NEXT_PAGES);
  it('has the 12 steps of the diagnosis (AT0.20769.1)', () => expect(steps).toHaveLength(12));
  for (const next of steps) {
    it(`${next}: linked reaches Confirm with auth_time absent, stale or fresh; unlinked is refused with the page text`, async () => {
      for (const at of ['absent', 'stale', 'fresh'] as const) {
        await cleanDb(db);
        await mk({ githubId: 5150, googleId: 'g-sub-1', email: 'diag@example.test' });
        const { cb, jar } = await googleLeg(next, 'g-sub-1', at === 'absent' ? {} : { auth_time: nowS() - (at === 'stale' ? 3600 : 0) });
        expect(cb.status, at).toBe(303);
        const c = await confirm(jar);
        expect(c.status, at).toBe(200);
        expect(await text(c), at).toContain('Confirmed');
      }
      await cleanDb(db);
      await mk({ githubId: 5150, googleId: 'g-other', email: 'diag@example.test' });
      const { cb } = await googleLeg(next, 'g-sub-1', { auth_time: nowS() });
      expect(cb.status).toBe(403);
      expect(await text(cb)).toContain(UNLINKED);
      expect(await db.freshSignIn.count()).toBe(0);
    });
  }
});

describe('#9920 the page for a Google account with no account behind it says so, and the same for any such account (no oracle)', () => {
  it('is the same status and body for an unknown Google id and for one whose account is deleted', async () => {
    await mk({ googleId: 'g-gone', deletedAt: new Date() });
    const unknown = await googleLeg('register', 'g-nobody');
    const deleted = await googleLeg('register', 'g-gone');
    expect(unknown.cb.status).toBe(403);
    expect(deleted.cb.status).toBe(403);
    const [a, b] = [await text(unknown.cb), await text(deleted.cb)];
    expect(a).toContain(UNLINKED);
    expect(b).toBe(a);
    expect(await db.freshSignIn.count()).toBe(0);
  });
  it('a refusal that is not about the account keeps the generic page (a wrong state says nothing about any account)', async () => {
    const r = await googleLeg('register', 'g-nobody', {}, { state: 'f'.repeat(32) });
    expect(r.cb.status).toBeGreaterThanOrEqual(400);
    expect(await text(r.cb)).not.toContain(UNLINKED);
  });
});

describe('#9920 what the leg keeps, unchanged by dropping auth_time (each red against a mutant removing it)', () => {
  it('the match is by Google id only: the same email on another account is not linked, nothing is created', async () => {
    const before = await mk({ googleId: 'g-other', email: 'same@example.test' });
    const { cb } = await googleLeg('register', 'g-new', { email: 'same@example.test' });
    expect(cb.status).toBe(403);
    expect(await db.user.count()).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: before.id } })).googleId).toBe('g-other');
    expect(await db.freshSignIn.count()).toBe(0);
  });

  it('the leg has its own state: an unknown state, a used one and an expired one each refuse and record nothing', async () => {
    await mk({ googleId: 'g-sub-1' });
    const unknown = await googleLeg('register', 'g-sub-1', {}, { state: 'e'.repeat(32) });
    expect(unknown.cb.status).toBeGreaterThanOrEqual(400);
    const first = await googleLeg('register', 'g-sub-1');
    expect(first.cb.status).toBe(303);
    const again = await realFetch(`${base}/auth/google/callback?code=c&state=${first.state}`, { redirect: 'manual' });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await db.freshSignIn.count()).toBe(1);
    // expired: the state's own expiry
    const start = await realFetch(`${base}/passkeys/sign-in/google/start`, { method: 'POST', redirect: 'manual', headers: { origin: ORIGIN } });
    const authorize = new URL(start.headers.get('location')!);
    await db.pendingLoginState.update({ where: { state: authorize.searchParams.get('state')! }, data: { expiresAt: new Date(Date.now() - 1000) } });
    claims.google = { sub: 'g-sub-1', nonce: authorize.searchParams.get('nonce')! };
    const late = await realFetch(`${base}/auth/google/callback?code=c&state=${authorize.searchParams.get('state')}`, { redirect: 'manual' });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(await db.freshSignIn.count()).toBe(1);
  });

  it('the leg has its own nonce: a token with another nonce, or none, refuses and records nothing', async () => {
    await mk({ googleId: 'g-sub-1' });
    for (const nonce of ['x'.repeat(43), undefined]) {
      const { cb } = await googleLeg('register', 'g-sub-1', { nonce });
      expect(cb.status).toBeGreaterThanOrEqual(400);
    }
    expect(await db.freshSignIn.count()).toBe(0);
  });

  it('the browser binding: another browser cannot confirm the leg, and the browser that started it still can', async () => {
    await mk({ googleId: 'g-sub-1' });
    const { cb, jar } = await googleLeg('register', 'g-sub-1');
    expect(cb.status).toBe(303);
    const stranger = new Map(jar); stranger.delete('amalit_ceremony_browser');
    stranger.set('amalit_ceremony_browser', 'a'.repeat(43));
    expect((await confirm(stranger)).status).toBe(403);
    expect((await confirm(jar)).status).toBe(200);
  });

  it('single use: a confirmed leg is spent by one step and not by a second', async () => {
    const u = await mk({ googleId: 'g-sub-1' });
    const { cb, jar } = await googleLeg('register', 'g-sub-1');
    expect(cb.status).toBe(303);
    expect((await confirm(jar)).status).toBe(200);
    const hash = h(jar.get('amalit_ceremony_browser')!);
    const spend = () => db.$transaction((tx) => consumeFreshSignIn(tx, { browserNonceHash: hash, actingUserId: u.id, purpose: 'register', strong: ['google'] }));
    expect(await spend()).not.toBeNull();
    expect(await spend()).toBeNull();
  });

  it('the 10 minutes: a confirmed leg older than FRESH_SIGN_IN_MAX_AGE_SECONDS after its proof is not spent', async () => {
    const u = await mk({ googleId: 'g-sub-1' });
    const { jar } = await googleLeg('register', 'g-sub-1');
    expect((await confirm(jar)).status).toBe(200);
    // Past the set-once guard, as `freshSignIn1631.test.ts` ages a row.
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      await tx.$executeRaw`UPDATE fresh_sign_ins SET created_at = created_at - make_interval(secs => ${FRESH_SIGN_IN_MAX_AGE_SECONDS + 5}),
        signed_in_at = signed_in_at - make_interval(secs => ${FRESH_SIGN_IN_MAX_AGE_SECONDS + 5}), confirmed_at = confirmed_at - make_interval(secs => ${FRESH_SIGN_IN_MAX_AGE_SECONDS + 5})`;
    });
    const hash = h(jar.get('amalit_ceremony_browser')!);
    expect(await db.$transaction((tx) => consumeFreshSignIn(tx, { browserNonceHash: hash, actingUserId: u.id, purpose: 'register', strong: ['google'] }))).toBeNull();
  });
});

// amalit-server#10008 (follow-ups of #9945): the confirmation of another account's Google id, end to end, and the leg's Confirm guards.
describe('#10008 a Google confirmation of another account is refused for the step and is not spent', () => {
  const PAGE = '/passkeys/sign-ins/disconnect/github';
  // The page's link goes to the portal's account settings, so the portal's address is set (without one the page has no link).
  beforeEach(() => { vi.stubEnv('FRONTEND_URL', 'https://portal.example.test'); });
  const page = (jar: Map<string, string>, method: 'GET' | 'POST', query = '') => realFetch(`${base}${PAGE}${query}`, { method, redirect: 'manual',
    headers: { origin: ORIGIN, cookie: cookieHeader(jar), ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, ...(method === 'POST' ? { body: '' } : {}) });
  // The server's sentence for a confirmation of another account than the one open in account settings (signInLinkRoutes.ts, account_mismatch).
  const MISMATCH = 'You confirmed a different account from the one open in account settings. Nothing was changed. To confirm again, go back to account settings and confirm with the account that is open there.';
  // The link on that page says what it does (amalit-server#10045): a verb, not only a place.
  const CONFIRM_AGAIN_LINK = '>Go back and confirm again</a>';
  const where = async (r: Response) => `${r.headers.get('location') ?? ''}${await r.text()}`;

  it('a step opened for account A and confirmed with B\'s Google account says it was another account, changes nothing, and leaves B\'s confirmation unspent', async () => {
    const a = await mk({ githubId: 7001, googleId: 'g-a', email: 'a@example.test' });
    const b = await mk({ googleId: 'g-b', email: 'b@example.test' });
    const { jar, cb } = await googleLeg('disconnect-github', 'g-b');
    expect(cb.status).toBe(303);
    expect((await confirm(jar)).status).toBe(200);
    // The portal named A (the account the person has open); the confirmation on this browser is B's.
    const asked = await page(jar, 'GET', `?account=${a.id}`);
    for (const [k, v] of jarOf(asked)) jar.set(k, v);
    const asks = [asked, await page(jar, 'POST')];
    // Both statuses (the refusal is a 403 page, for the GET that names A and for the POST), and the page leaves nothing of B in its body (#10045).
    expect(asks.map((r) => r.status)).toEqual([403, 403]);
    for (const r of asks) {
      const body = await where(r.clone());
      expect(body).toContain(MISMATCH);
      expect(body).toContain(CONFIRM_AGAIN_LINK);
      for (const bs of [b.id, b.email!, 'g-b']) expect(body, `the page leaks ${bs}`).not.toContain(bs);
    }
    // Nothing changed on A or on B, and B's confirmation is still there, unspent (read the row after).
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).githubId).toBe(7001);
    expect((await db.user.findUniqueOrThrow({ where: { id: b.id } })).googleId).toBe('g-b');
    expect(await db.freshSignIn.findMany({ where: { consumedAt: { not: null } } })).toEqual([]);
    const row = await db.freshSignIn.findFirstOrThrow({ where: { userId: b.id, method: 'google' } });
    expect(row).toMatchObject({ consumedAt: null });
    expect(row.confirmedAt).not.toBeNull();
    // ...and it is B's alone: A cannot spend it, B can.
    const hash = h(jar.get('amalit_ceremony_browser')!);
    const spend = (id: string) => db.$transaction((tx) => consumeFreshSignIn(tx, { browserNonceHash: hash, actingUserId: id, purpose: 'disconnect:github', strong: ['google'] }));
    expect(await spend(a.id)).toBeNull();
    expect(await spend(b.id)).not.toBeNull();
  });

  // The control (#10045): the same step with A's own Google account is not refused as another account, and it goes through.
  it('the same step confirmed with A\'s own Google account works: no mismatch page, and the disconnect is done', async () => {
    const a = await mk({ githubId: 7001, googleId: 'g-a', email: 'a@example.test' });
    const { jar, cb } = await googleLeg('disconnect-github', 'g-a');
    expect(cb.status).toBe(303);
    expect((await confirm(jar)).status).toBe(200);
    const asked = await page(jar, 'GET', `?account=${a.id}`);
    for (const [k, v] of jarOf(asked)) jar.set(k, v);
    expect(asked.status).toBe(200);
    expect(await where(asked)).not.toContain(MISMATCH);
    const done = await page(jar, 'POST');
    expect(done.status).toBe(200);
    expect(await where(done)).not.toContain(MISMATCH);
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).githubId).toBeNull();
  });
});

describe('#10008 Confirm spends a leg once, and only before it expires (the expiry row and the SQL-alone row are each red against a mutant removing the guard in confirmFreshSignIn; the route row also holds on the set-once trigger)', () => {
  it('a confirmed leg is not confirmed a second time (confirmed_at IS NULL)', async () => {
    await mk({ googleId: 'g-sub-1' });
    const { jar } = await googleLeg('register', 'g-sub-1');
    expect((await confirm(jar)).status).toBe(200);
    const first = await db.freshSignIn.findFirstOrThrow({});
    expect((await confirm(jar)).status).toBe(403);
    expect((await db.freshSignIn.findUniqueOrThrow({ where: { id: first.id } })).confirmedAt).toEqual(first.confirmedAt);
  });

  // The database also refuses to move confirmed_at once set (a trigger), so the route's 403 above holds with the SQL guard gone. With the
  // trigger out of the way (replica role, inside one transaction) the SQL guard alone is pinned.
  it('the SQL guard alone: a second confirmation of a confirmed leg matches no row, with the trigger switched off', async () => {
    await mk({ googleId: 'g-sub-1' });
    const { jar } = await googleLeg('register', 'g-sub-1');
    const input = { legSecret: jar.get('amalit_ceremony_leg')!, browserNonceHash: h(jar.get('amalit_ceremony_browser')!), channel: 'idp' as const };
    const got = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      return [await confirmFreshSignIn(tx as never, input), await confirmFreshSignIn(tx as never, input)];
    });
    expect(got).toEqual([true, false]);
  });

  it('an expired leg is not confirmed (expires_at > now)', async () => {
    await mk({ googleId: 'g-sub-1' });
    const { jar } = await googleLeg('register', 'g-sub-1');
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      await tx.$executeRaw`UPDATE fresh_sign_ins SET created_at = created_at - interval '2 hours', signed_in_at = signed_in_at - interval '2 hours', expires_at = expires_at - interval '2 hours'`;
    });
    expect((await confirm(jar)).status).toBe(403);
    expect((await db.freshSignIn.findFirstOrThrow({})).confirmedAt).toBeNull();
  });
});

describe('#10008 the unlinked page is one fixed text per provider, never a caller\'s string', () => {
  it('holds plain text only (no markup), so a body cannot carry any', () => {
    for (const t of Object.values(UNLINKED_TEXT)) expect(t).not.toMatch(/[<>&]/);
    expect(UNLINKED_TEXT.google).toBe(UNLINKED);
  });
});
