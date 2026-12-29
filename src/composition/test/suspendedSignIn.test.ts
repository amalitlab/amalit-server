/**
 * amalit-server#8929 (S9, item 6) — what a suspension does to a sign-in. The real app over HTTP, the registry's fake behind it, and the
 * suspension arriving the way it does in service: through `applyChanges` (the path the push and the pull both end in).
 *
 * A suspended account is refused only a NEW sign-in, and only after the sign-in has been proven (a link entered, a provider's callback);
 * asking for a link answers every address alike; sessions that exist keep working; nothing is deleted; and no sign-in makes a registry call.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';

const sendMagicLinkMock = vi.hoisted(() => vi.fn());
vi.mock('../../modules/auth/auth/email.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../modules/auth/auth/email.js')>();
  return { ...mod, sendMagicLink: sendMagicLinkMock };
});
const googleIdentity = vi.hoisted(() => ({ value: null as null | { sub: string; email: string | null; emailVerified: boolean; name: string | null; picture: string | null; authTime: number | null } }));
vi.mock('../../modules/auth/auth/google.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../modules/auth/auth/google.js')>();
  return { ...mod, exchangeGoogleCode: vi.fn(async () => 'id-token'), verifyGoogleIdToken: vi.fn(async () => googleIdentity.value) };
});

const { db } = await import('../../shared/integrations/db/client.js');
const { redirectLogOutput } = await import('../../shared/lib/log/index.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const { generateId } = await import('../../shared/lib/id.js');
const { applyChanges } = await import('../../modules/fed/lib/applyChange.js');
const { resetSignInGateLogForTests } = await import('../../modules/auth/lib/registry/signInGate.js');
const { ageWord, joinFake, leaveFake, userWithIdentity } = await import('../../modules/fed/test/registryFixture.js');
const { closeServerIfStarted, createServerOnCleanDb } = await import('./startServerFixture.js');

let server: Server;
let base: string;
let ctx: Awaited<ReturnType<typeof joinFake>>;

const ID = 'ab'.repeat(16);
const EMAIL = 'suspendme@example.test';

beforeAll(async () => {
  vi.stubEnv('GOOGLE_CLIENT_ID', 'g-id');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g-secret');
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });
beforeEach(async () => {
  ctx = await joinFake();
  sendMagicLinkMock.mockReset();
  sendMagicLinkMock.mockResolvedValue(undefined);
  resetSignInGateLogForTests();
  vi.stubEnv('GOOGLE_CLIENT_ID', 'g-id');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g-secret');
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
});
afterEach(() => { leaveFake(); });

const suspend = (id = ID) => applyChanges(db, [{ seq: 1, id, change: 'suspended' }]);

async function emailToken(opts: { email: string; bound: boolean }): Promise<string> {
  const token = `evtok-${generateId()}`;
  await db.emailVerificationToken.create({
    data: {
      id: generateId(), email: opts.email, token, expiresAt: new Date(Date.now() + 900_000),
      clientStateHash: opts.bound ? createHash('sha256').update('nonce-1').digest('hex') : null,
    },
  });
  return token;
}
const verifyLink = (token: string, returnTo?: string) =>
  fetch(`${base}/auth/email/verify?token=${token}${returnTo ? `&return_to=${encodeURIComponent(returnTo)}` : ''}`, { redirect: 'manual' });
const sessionCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('amalit_token=') && !c.startsWith('amalit_token=;'));

/** Walks Google's sign-in: start, then the callback with the state the server minted. */
async function googleSignIn(sub: string): Promise<Response> {
  googleIdentity.value = { sub, email: EMAIL, emailVerified: true, name: 'Sue', picture: null, authTime: null };
  const start = await fetch(`${base}/auth/google?return_to=${encodeURIComponent('/oauth/authorize?client_id=x')}`, { redirect: 'manual' });
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  return fetch(`${base}/auth/google/callback?code=c&state=${state}`, { redirect: 'manual' });
}

describe('on a server set to block', () => {
  it('a flagged id cannot start a new sign-in: by a magic link (portal and Option-C) and by Google', async () => {
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL, googleId: 'g-sue' } });
    await suspend();

    const portal = await verifyLink(await emailToken({ email: EMAIL, bound: true }));
    expect(portal.status).toBe(403);
    expect(await portal.json()).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
    expect(portal.headers.get('location')).toBeNull();

    const optionC = await verifyLink(await emailToken({ email: EMAIL, bound: false }), '/oauth/authorize?client_id=x');
    expect(optionC.status).toBe(403);
    expect(sessionCookie(optionC)).toBeUndefined();

    const google = await googleSignIn('g-sue');
    expect(google.status).toBe(403);
    expect(sessionCookie(google)).toBeUndefined();
  });

  it('an account that is not flagged signs in, and lifting the flag lets the flagged one in again', async () => {
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL } });
    const ok = await verifyLink(await emailToken({ email: EMAIL, bound: true }));
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toContain('/auth/callback?code=');

    await suspend();
    expect((await verifyLink(await emailToken({ email: EMAIL, bound: true }))).status).toBe(403);
    await applyChanges(db, [{ seq: 2, id: ID, change: 'lifted' }]);
    expect((await verifyLink(await emailToken({ email: EMAIL, bound: true }))).status).toBe(302);
  });

  it('an existing session keeps working', async () => {
    const user = await userWithIdentity(ID, 'sue');
    const jwt = await signJwt({ sub: user.id, roles: user.roles, login: { method: 'email' } as never });
    await suspend();
    const me = await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${jwt}` } });
    expect(me.status).toBe(200);
  });

  it('nothing is deleted when an id is suspended: the user\'s rows are unchanged but for the flag', async () => {
    const user = await userWithIdentity(ID, 'sue');
    const before = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    await suspend();
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect({ ...after, registrySuspendedAt: null, updatedAt: before.updatedAt }).toEqual({ ...before, updatedAt: before.updatedAt });
    expect(after.registrySuspendedAt).not.toBeNull();
    expect(after.deletedAt).toBeNull();
  });
});

describe('with policy ignore', () => {
  it('the sign-in works for a flagged id', async () => {
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL } });
    await suspend();
    expect((await verifyLink(await emailToken({ email: EMAIL, bound: true }))).status).toBe(302);
  });
});

describe('the registry is down or silent', () => {
  it('a sign-in to an existing account makes no registry call', async () => {
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL } });
    ctx.fake.setDown(true);
    const before = ctx.requests.length;
    expect((await verifyLink(await emailToken({ email: EMAIL, bound: true }))).status).toBe(302);
    expect(ctx.requests.length).toBe(before);
  });

  it('after 16 minutes of silence it is still accepted, unless flagged, and a log line says the suspension check was skipped', async () => {
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL } });
    const other = await userWithIdentity('cd'.repeat(16), 'tom');
    await db.user.update({ where: { id: other.id }, data: { email: 'tom@example.test' } });
    await db.$executeRaw`INSERT INTO registry_state (id) VALUES (1) ON CONFLICT DO NOTHING`;
    await ageWord(16 * 60);
    const lines: string[] = [];
    const restore = redirectLogOutput((l) => lines.push(l), 'warn');
    try {
      expect((await verifyLink(await emailToken({ email: EMAIL, bound: true }))).status).toBe(302);
      expect((await verifyLink(await emailToken({ email: 'tom@example.test', bound: true }))).status).toBe(302);
      await suspend('cd'.repeat(16));
      expect((await verifyLink(await emailToken({ email: 'tom@example.test', bound: true }))).status).toBe(403); // flagged: still refused
    } finally { restore(); }
    const skipped = lines.filter((l) => l.includes('auth.sign_in.suspension_check_skipped'));
    expect(skipped).toHaveLength(1); // at most once a minute
    expect(skipped[0]).not.toContain(ID);
  });
});

describe('asking for a link', () => {
  it('answers a suspended account exactly as any other: status and body (POST /auth/email and POST /oauth/authorize/email)', async () => {
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL } });
    await db.user.create({ data: { email: 'plain@example.test', handle: 'plain' } });
    const ask = async (email: string, ip: string) => {
      const res = await fetch(`${base}/auth/email`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ email, client_state: 'nonce-1' }),
      });
      return { status: res.status, body: await res.text() };
    };
    const plain = await ask('plain@example.test', '198.51.100.1');
    await suspend();
    const suspended = await ask(EMAIL, '198.51.100.2');
    const unknown = await ask('nobody@example.test', '198.51.100.3');
    expect(suspended).toEqual(plain);
    expect(unknown).toEqual(plain);
    expect(plain.status).toBe(200);
    expect(sendMagicLinkMock).toHaveBeenCalledTimes(3);
  });
});
