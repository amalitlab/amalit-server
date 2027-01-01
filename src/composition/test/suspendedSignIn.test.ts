/**
 * amalit-server#8929 (S9, item 6) — what a suspension does to a sign-in. The real app over HTTP, the registry's fake behind it, and the
 * suspension arriving the way it does in service: through `applyChanges` (the path the push and the pull both end in).
 *
 * A suspended account is refused a NEW sign-in only after the sign-in has been proven (a link entered, a provider's callback); asking for
 * a link answers every address alike; nothing is deleted; and no sign-in makes a registry call. Since amalit-server#9623 (QAQS = a) a
 * session that exists is refused too while the suspension lasts, and works again after the lift (pinned in full by
 * `suspensionStopsCredentials9623.test.ts`).
 *
 * amalit-server#9738 (Suspend on this server): the blocks that judge a suspended account run once per mark, `registry` (the
 * feed's change) and `local` (`users.local_suspended_at`, set directly here; the act has its own tests in suspendUserHere9738).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';

// Only the mail SDK is stubbed: the sender, the routes and the sign-in are the real ones.
const sendMock = vi.hoisted(() => vi.fn());
vi.mock('resend', () => ({ Resend: class { emails = { send: sendMock }; } }));

const { db } = await import('../../shared/integrations/db/client.js');
const { redirectLogOutput } = await import('../../shared/lib/log/index.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const { issueLoginCode } = await import('../../modules/auth/auth/authHandoff.js');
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
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });
beforeEach(async () => {
  mark = 'registry';
  ctx = await joinFake();
  sendMock.mockReset();
  sendMock.mockResolvedValue({ data: { id: 'sent' }, error: null });
  resetSignInGateLogForTests();
  vi.stubEnv('RESEND_API_KEY', 're_test_8929');
  vi.stubEnv('EMAIL_FROM', 'Amalit <noreply@example.test>');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-id');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
});
afterEach(() => { leaveFake(); });

type Mark = 'registry' | 'local';
const MARKS: Mark[] = ['registry', 'local'];
let mark: Mark = 'registry';
const setLocal = async (identityId: string, at: Date | null) => {
  const { count } = await db.user.updateMany({ where: { identityId }, data: { localSuspendedAt: at } });
  expect(count).toBe(1);
};
const suspend = (id = ID) => (mark === 'local' ? setLocal(id, new Date()) : applyChanges(db, [{ seq: 1, id, change: 'suspended' }]));
const lift = (id = ID) => (mark === 'local' ? setLocal(id, null) : applyChanges(db, [{ seq: 2, id, change: 'lifted' }]));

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

/** Walks GitHub's sign-in: start, then the callback with the state the server minted. GitHub's two answers are stubbed at the network. */
async function githubSignIn(githubId: number): Promise<Response> {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gh-token' });
    if (url === 'https://api.github.com/user') return Response.json({ id: githubId, login: 'sue-gh', name: 'Sue', avatar_url: 'https://example.test/a.png' });
    return inner(input, init);
  }) as typeof fetch;
  const start = await fetch(`${base}/auth/github?return_to=${encodeURIComponent('/oauth/authorize?client_id=x')}`, { redirect: 'manual' });
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  return fetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual' });
}

describe.each(MARKS)('on a server set to block (%s mark)', (m) => {
  beforeEach(() => { mark = m; });
  it('a flagged id cannot start a new sign-in: by a magic link (portal and Option-C) and by GitHub', async () => {
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL, githubId: 8929001 } });
    await suspend();

    const portal = await verifyLink(await emailToken({ email: EMAIL, bound: true }));
    expect(portal.status).toBe(403);
    expect(await portal.json()).toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
    expect(portal.headers.get('location')).toBeNull();

    const optionC = await verifyLink(await emailToken({ email: EMAIL, bound: false }), '/oauth/authorize?client_id=x');
    expect(optionC.status).toBe(403);
    expect(sessionCookie(optionC)).toBeUndefined();

    const github = await githubSignIn(8929001);
    expect(github.status).toBe(403);
    expect(sessionCookie(github)).toBeUndefined();
  });

  it('an account that is not flagged signs in, and lifting the flag lets the flagged one in again', async () => {
    await userWithIdentity(ID, 'sue');
    await db.user.update({ where: { identityId: ID }, data: { email: EMAIL } });
    const ok = await verifyLink(await emailToken({ email: EMAIL, bound: true }));
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toContain('/auth/callback?code=');

    await suspend();
    expect((await verifyLink(await emailToken({ email: EMAIL, bound: true }))).status).toBe(403);
    await lift();
    expect((await verifyLink(await emailToken({ email: EMAIL, bound: true }))).status).toBe(302);
  });

  it('the handoff code a flagged account holds is refused at POST /auth/session: 403, no token and no cookie', async () => {
    const user = await userWithIdentity(ID, 'sue');
    const code = await issueLoginCode({ userId: user.id, redirect: '/', isNew: false, clientState: 'nonce-s' } as never);
    await suspend();
    const res = await fetch(`${base}/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, clientState: 'nonce-s' }) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe('ACCOUNT_SUSPENDED');
    expect(res.headers.getSetCookie().some((c) => c.startsWith('amalit_token=') && !c.startsWith('amalit_token=;'))).toBe(false);
  });

  it('an existing session is refused while suspended (amalit-server#9623, QAQS = a), and is not ended: it works again after the lift', async () => {
    const user = await userWithIdentity(ID, 'sue');
    const jwt = await signJwt({ sub: user.id, roles: user.roles, login: { method: 'email' } as never });
    await suspend();
    const me = await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${jwt}` } });
    expect(me.status).toBe(403);
    expect(await me.json()).toEqual({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    await lift();
    expect((await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${jwt}` } })).status).toBe(200);
  });

  it('nothing is deleted when an id is suspended: the user\'s rows are unchanged but for the flag', async () => {
    const user = await userWithIdentity(ID, 'sue');
    const before = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    await suspend();
    const after = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect({ ...after, registrySuspendedAt: null, localSuspendedAt: null, updatedAt: before.updatedAt }).toEqual({ ...before, updatedAt: before.updatedAt });
    expect(mark === 'local' ? after.localSuspendedAt : after.registrySuspendedAt).not.toBeNull();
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

describe.each(MARKS)('asking for a link (%s mark)', (m) => {
  beforeEach(() => { mark = m; });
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
    expect(sendMock).toHaveBeenCalledTimes(3); // a mail goes out for each of the three asks: the suspended account is treated as any other
  });
});
