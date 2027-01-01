/**
 * App Review demo access, portal door (`src/modules/auth/auth/reviewDemo.ts`): a store reviewer opens the portal from the app and
 * deletes the account there, and can read no mail. The portal's own calls run here for real: `POST /auth/email`, the
 * browser's `GET`/`POST /auth/email/code`, `POST /auth/session`, and `deleteUser` on the session it returns.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const DEMO_EMAIL = 'review-demo@example.test';
const DEMO_CODE = '424242424242';
const NONCE = 'a'.repeat(64);
const PORTAL = 'https://portal.example.test';

let server: Server;
let baseUrl: string;

/** The mail provider's API, answered here; every other request goes out as it is. */
const realFetch = globalThis.fetch;
const mailSent = vi.fn();
const fetchWithoutMail: typeof fetch = async (input, init) => {
  if (new URL(input instanceof Request ? input.url : input).hostname !== 'api.resend.com') return realFetch(input, init);
  mailSent();
  return Response.json({ id: 'mail-1' });
};

/** Each test gets its own server, so one test's code guesses do not spend another's budget. */
beforeEach(async () => {
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await cleanDb(db);
  mailSent.mockReset();
  vi.stubGlobal('fetch', fetchWithoutMail);
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('FRONTEND_URL', PORTAL);
  vi.stubEnv('REVIEW_DEMO_EMAIL', DEMO_EMAIL);
  vi.stubEnv('REVIEW_DEMO_CODE', DEMO_CODE);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await closeServerIfStarted(server);
});

const createDemoUser = () =>
  db.user.create({ data: { id: generateId(), handle: 'review-demo', email: DEMO_EMAIL, roles: ['READER'] } });

const postEmail = (email: string) => fetch(`${baseUrl}/auth/email`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, clientState: NONCE, redirect: '/app/account' }),
});

const getCodePage = (query: Record<string, string> = { client_state: NONCE, redirect: '/app/account?reauth=delete' }) =>
  fetch(`${baseUrl}/auth/email/code?${new URLSearchParams(query)}`, { redirect: 'manual' });

/** Open the code page like a browser; `submit` posts it with the page's own hidden fields and cookie. */
async function openCodePage(query?: Record<string, string>) {
  const page = await getCodePage(query);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('action="/auth/email/code"');
  const fields = Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const cookie = (page.headers.get('set-cookie') ?? '').match(/_amalit_csrf=[^;]+/)![0];
  return {
    submit: (code: string, overrides: Record<string, string> = {}) => fetch(`${baseUrl}/auth/email/code`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams({ ...fields, email: DEMO_EMAIL, code, ...overrides }).toString(),
    }),
  };
}

const submitCode = async (code: string, overrides: Record<string, string> = {}, query?: Record<string, string>) =>
  (await openCodePage(query)).submit(code, overrides);

const redeem = (code: string, clientState?: string) => fetch(`${baseUrl}/auth/session`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ code, clientState }),
});

const handoffCode = (res: Response) => new URL(res.headers.get('location')!).searchParams.get('code')!;

describe('POST /auth/email with the demo address', () => {
  it('sends no mail and tells the portal to ask for the code, whatever the case of the address', async () => {
    const res = await postEmail(DEMO_EMAIL.toUpperCase());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accessCode: true });
    expect(mailSent).not.toHaveBeenCalled();
  });

  it('another address gets its mail and no code step', async () => {
    const res = await postEmail('someone-else@example.test');
    expect(await res.json()).toEqual({ ok: true });
    expect(mailSent).toHaveBeenCalledTimes(1);
  });

  it('spends no send budget and needs no bot check: a reviewer is never refused here', async () => {
    vi.stubEnv('SIGNUP_TURNSTILE_ENABLED', 'true');
    for (let i = 0; i < 12; i++) expect((await postEmail(DEMO_EMAIL)).status).toBe(200);
    // Control: the bot check is on for everyone else.
    expect((await postEmail('someone-else@example.test')).status).toBe(403);
  });

  it.each(['REVIEW_DEMO_EMAIL', 'REVIEW_DEMO_CODE'])('without %s the address is ordinary, there is no code page, and a code signs nobody in', async (name) => {
    await createDemoUser();
    const form = await openCodePage();
    vi.stubEnv(name, '');
    expect((await form.submit(DEMO_CODE)).status).toBe(400);
    expect((await form.submit('')).status).toBe(400);
    expect(await (await postEmail(DEMO_EMAIL)).json()).toEqual({ ok: true });
    expect(mailSent).toHaveBeenCalledTimes(1);
    expect((await getCodePage()).status).toBe(404);
  });
});

describe('/auth/email/code', () => {
  it('the code page takes the browser nonce as 64 hex digits only, so nothing else is ever put in its form', async () => {
    for (const client_state of ['"><script>alert(1)</script>', 'a'.repeat(63), 'A'.repeat(64), 'a'.repeat(65)]) {
      const res = await getCodePage({ client_state });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain('<script>');
    }
    expect((await getCodePage({ client_state: NONCE })).status).toBe(200);
  });

  it('the right code signs the existing user in to the portal browser that started, and only there', async () => {
    const user = await createDemoUser();
    const res = await submitCode(DEMO_CODE);
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(`${PORTAL}/auth/callback`);

    // A second browser cannot use the code (#505); the attempt spends it.
    expect((await redeem(handoffCode(res), 'b'.repeat(64))).status).toBe(400);

    const session = await redeem(handoffCode(await submitCode(DEMO_CODE)), NONCE);
    expect(session.status).toBe(200);
    const { token, redirect, isNew } = (await session.json()) as { token: string; redirect: string; isNew: boolean };
    expect({ redirect, isNew }).toEqual({ redirect: '/app/account?reauth=delete', isNew: false });
    expect(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub).toBe(user.id);
  });

  it('the sign-in is recorded with method email, as an emailed link is, and writes no fresh_sign_ins row (a passkey or sign-in step never accepts it)', async () => {
    const user = await createDemoUser();
    const session = await redeem(handoffCode(await submitCode(DEMO_CODE)), NONCE);
    const { token } = (await session.json()) as { token: string };
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { sub: string; login?: { method?: string } };
    expect(claims.sub).toBe(user.id);
    expect(claims.login?.method).toBe('email');
    expect(await db.freshSignIn.count()).toBe(0);
  });

  it('the session is fresh enough to delete the account', async () => {
    const user = await createDemoUser();
    const session = await redeem(handoffCode(await submitCode(DEMO_CODE)), NONCE);
    const { token } = (await session.json()) as { token: string };
    const res = await fetch(`${baseUrl}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ query: 'mutation($id: ID!) { deleteUser(userRef: $id) }', variables: { id: user.id } }),
    });
    expect(await res.json()).toEqual({ data: { deleteUser: true } });
    // The code signs in to nothing once the account is gone, and creates nothing.
    expect((await submitCode(DEMO_CODE)).status).toBe(400);
    expect(await db.user.count({ where: { email: DEMO_EMAIL, deletedAt: null } })).toBe(0);
  });

  it('a soft-deleted user is not signed in, even one that kept its address', async () => {
    const user = await createDemoUser();
    await db.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });
    expect((await submitCode(DEMO_CODE)).status).toBe(400);
  });

  it.each([
    ['a wrong code', '999999999999', {}],
    ['an empty code', '', {}],
    ['no browser nonce', DEMO_CODE, { client_state: '' }],
    ['a nonce that is not 64 hex digits', DEMO_CODE, { client_state: '"><script>x</script>' }],
    ['the right code without the address', DEMO_CODE, { email: '' }],
    ['the right code with another address', DEMO_CODE, { email: 'someone-else@example.test' }],
  ])('%s is one generic 400 and mints nothing', async (_label, code, overrides) => {
    await createDemoUser();
    const res = await submitCode(code, overrides);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Sign-in failed' });
    expect(await db.authHandoffCode.count()).toBe(0);
  });

  it('the page needs the portal nonce, is not cached or framed, and allows the return to the portal', async () => {
    expect((await getCodePage({ redirect: '/app/account' })).status).toBe(400);
    const page = await getCodePage();
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('content-security-policy')).toContain(`form-action 'self' ${PORTAL};`);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('a redirect that leaves the portal is dropped, in the link and in the form', async () => {
    await createDemoUser();
    const query = { client_state: NONCE, redirect: 'https://evil.example/x' };
    for (const overrides of [{}, { redirect: '//evil.example' }] as Record<string, string>[]) {
      const session = await redeem(handoffCode(await submitCode(DEMO_CODE, overrides, query)), NONCE);
      expect(((await session.json()) as { redirect: string }).redirect).toBe('/');
    }
  });

  it('a POST without the page\'s CSRF token is refused', async () => {
    await createDemoUser();
    const res = await fetch(`${baseUrl}/auth/email/code`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_state: NONCE, email: DEMO_EMAIL, code: DEMO_CODE }).toString(),
    });
    expect(res.status).toBe(403);
    expect(await db.authHandoffCode.count()).toBe(0);
  });

  it('ten guesses in all, across the portal form and the app form', async () => {
    await createDemoUser();
    const guess = (path: string) => fetch(`${baseUrl}${path}`, { method: 'POST', redirect: 'manual' }).then((r) => r.status);
    for (let i = 0; i < 5; i++) {
      expect(await guess('/auth/email/code')).toBe(403);
      expect(await guess('/oauth/authorize/email/code')).toBe(403);
    }
    expect(await guess('/auth/email/code')).toBe(429);
    expect(await guess('/oauth/authorize/email/code')).toBe(429);
  });
});

describe('the code signs in a plain account only', () => {
  const importReviewDemo = async () => (await import('../../modules/auth/auth/reviewDemo.js')).reviewDemoUserFor;
  const give = async (roles: ('READER' | 'CONTRIBUTOR' | 'ADMIN' | 'OWNER' | 'BILLING')[]) =>
    db.user.create({ data: { id: generateId(), handle: 'review-demo', email: DEMO_EMAIL, roles } });
  const org = () => db.organization.create({ data: { name: 'o', urn: `o${generateId().slice(-6)}` } });

  it('the demo account as configured (platform READER, no admin membership) is signed in', async () => {
    const user = await give(['READER']);
    expect((await (await importReviewDemo())(DEMO_EMAIL, DEMO_CODE))?.id).toBe(user.id);
  });

  it.each(['ADMIN', 'OWNER', 'BILLING', 'CONTRIBUTOR'] as const)('an account with the platform role %s is refused like a wrong code, by the shared check and at the portal', async (role) => {
    await give([role]);
    expect(await (await importReviewDemo())(DEMO_EMAIL, DEMO_CODE)).toBeNull();
    const res = await submitCode(DEMO_CODE);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Sign-in failed' });
  });

  it.each(['ADMIN', 'OWNER'] as const)('a live %s membership of an organization is refused, a deleted one is not', async (role) => {
    const user = await give(['READER']);
    const o = await org();
    const member = await db.orgMember.create({ data: { organizationId: o.id, userId: user.id, role } });
    expect(await (await importReviewDemo())(DEMO_EMAIL, DEMO_CODE)).toBeNull();
    expect((await submitCode(DEMO_CODE)).status).toBe(400);
    await db.orgMember.update({ where: { id: member.id }, data: { deletedAt: new Date() } });
    expect((await (await importReviewDemo())(DEMO_EMAIL, DEMO_CODE))?.id).toBe(user.id);
  });

  it('an ADMIN membership of a deleted organization does not count, as at every other gate (#1370)', async () => {
    const user = await give(['READER']);
    const o = await org();
    await db.orgMember.create({ data: { organizationId: o.id, userId: user.id, role: 'ADMIN' } });
    expect(await (await importReviewDemo())(DEMO_EMAIL, DEMO_CODE)).toBeNull();
    await db.organization.update({ where: { id: o.id }, data: { deletedAt: new Date() } });
    expect((await (await importReviewDemo())(DEMO_EMAIL, DEMO_CODE))?.id).toBe(user.id);
  });

  it('an organization READER or CONTRIBUTOR membership is ordinary', async () => {
    const user = await give(['READER']);
    const o = await org();
    await db.orgMember.create({ data: { organizationId: o.id, userId: user.id, role: 'CONTRIBUTOR' } });
    expect((await (await importReviewDemo())(DEMO_EMAIL, DEMO_CODE))?.id).toBe(user.id);
  });
});
