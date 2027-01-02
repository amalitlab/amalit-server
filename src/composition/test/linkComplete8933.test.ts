/**
 * amalit-server#8933 (S8b, item 2) — `POST /auth/link/proof` and `POST /auth/link/complete` on the running app. A created link issues
 * no session: no cookie and no handoff code, and `next` is the portal's ordinary sign-in with the proven provider (Xan's ruling on
 * question 1, #8933 8297413599).
 */
import { createHash, createPrivateKey } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLink, type BindMethod } from '@amalit/registry-client';
import { db } from '../../shared/integrations/db/client.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { joinFake, leaveFake, type JoinedFake } from '../../modules/fed/test/registryFixture.js';
import { LINK_START_LIMIT } from '../../modules/fed/api/linkRoutes.js';
import { setFeedCursor, setPrefixLength } from '../../modules/fed/lib/registryState.js';

let http: Server;
let base: string;
beforeAll(async () => {
  http = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });
afterEach(() => { leaveFake(); vi.unstubAllEnvs(); });

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
let n = 0;
const post = (path: string, body: unknown) => fetch(`${base}/auth/link/${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${(n++ % 200) + 20}` }, body: JSON.stringify(body),
});

let ctx: JoinedFake;
let a: Awaited<ReturnType<JoinedFake['fake']['addServer']>>;

beforeEach(async () => {
  ctx = await joinFake();
  a = await ctx.fake.addServer({ id: 'a', url: 'https://a.example.test' });
  vi.stubEnv('GOOGLE_CLIENT_ID', 'google-client'); vi.stubEnv('GOOGLE_CLIENT_SECRET', 'google-secret');
  vi.stubEnv('APPLE_CLIENT_ID', 'apple-client'); vi.stubEnv('APPLE_TEAM_ID', 'TEAM123456'); vi.stubEnv('APPLE_KEY_ID', 'K'); vi.stubEnv('APPLE_PRIVATE_KEY', 'P');
  vi.stubEnv('FRONTEND_URL', 'https://portal.example.test');
  await setFeedCursor(db, 0n);
  await setPrefixLength(db, 2);
  ctx.fake.setPrefixLength(2);
});

async function linkWith(proof: { m: BindMethod; value: string; team?: string }, name = 'pat'): Promise<string> {
  const { reservation } = await a.client.reserve(name);
  await a.client.confirm({ reservation, kind: 'user' });
  const { receipt } = await a.client.commit(reservation);
  const { token } = await buildLink({
    issuer: 'a', kid: a.kid, privateKey: createPrivateKey({ key: a.privateJwk, format: 'jwk' }), audience: 'eu',
    receipt, earlierHops: [], proof,
  });
  return token;
}

async function started(proof: { m: BindMethod; value: string; team?: string }, name = 'pat') {
  const link = await linkWith(proof, name);
  const r = await post('start', { link });
  expect(r.status).toBe(200);
  return { link, ceremony: ((await r.json()) as { ceremony: string }).ceremony };
}

describe('#8933 POST /auth/link/proof', () => {
  it('answers the provider\'s address for the proof-only leg, and writes a link-proof state', async () => {
    const { link, ceremony } = await started({ m: 'google', value: 'g-pat' });
    const r = await post('proof', { link, ceremony });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const { redirect } = (await r.json()) as { redirect: string };
    const state = new URL(redirect).searchParams.get('state')!;
    expect(new URL(redirect).origin).toBe('https://accounts.google.com');
    expect(await db.pendingLoginState.findUniqueOrThrow({ where: { state } })).toMatchObject({ linkProofHash: sha(ceremony), clientState: null, returnTo: null });
  });

  it('refuses a wrong ceremony, and Apple once this server\'s team is not the link\'s', async () => {
    const { link, ceremony } = await started({ m: 'google', value: 'g-pat' });
    expect((await post('proof', { link, ceremony: 'wrong' })).status).toBe(400);
    const apple = await started({ m: 'apple', value: 'a-pat', team: 'TEAM123456' }, 'pia');
    vi.stubEnv('APPLE_TEAM_ID', 'OTHERTEAM1');
    const r = await post('proof', apple);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: { code: 'LINK_REFUSED' } });
    expect(await db.pendingLoginState.count()).toBe(0);
  });
});

describe('#8933 POST /auth/link/complete', () => {
  it('a created link issues no session: no cookie, no handoff code; next is the portal\'s sign-in with the proven provider', async () => {
    const { link, ceremony } = await started({ m: 'google', value: 'g-pat' });
    await db.linkProofResult.create({ data: { ceremonyHash: sha(ceremony), provider: 'google', accountId: 'g-pat', expiresAt: new Date(Date.now() + 60_000) } });
    const r = await post('complete', { link, ceremony });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ result: 'created', next: 'https://portal.example.test/auth/start/google' });
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(await db.authHandoffCode.count()).toBe(0);
    expect(await db.user.findFirst({ where: { googleId: 'g-pat' } })).toMatchObject({ handle: 'pat' });
  });

  it('answers a refusal with its code, and on an island LINK_REFUSED', async () => {
    const { link, ceremony } = await started({ m: 'google', value: 'g-pat' });
    await db.linkProofResult.create({ data: { ceremonyHash: sha(ceremony), provider: 'google', accountId: 'someone-else', expiresAt: new Date(Date.now() + 60_000) } });
    const r = await post('complete', { link, ceremony });
    expect([r.status, await r.json()]).toEqual([400, { error: { code: 'LINK_PROOF_FAILED' } }]);
    leaveFake();
    const island = await post('complete', { link, ceremony });
    expect([island.status, await island.json()]).toEqual([400, { error: { code: 'LINK_REFUSED' } }]);
  });

  it('proof and complete are each limited per client address, like the start', async () => {
    for (const path of ['proof', 'complete']) {
      const from = path === 'proof' ? '192.0.2.50' : '192.0.2.51';
      const send = () => fetch(`${base}/auth/link/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: '{}' });
      for (let i = 0; i < LINK_START_LIMIT; i++) expect((await send()).status, path).toBe(400);
      const over = await send();
      expect(over.status, path).toBe(429);
      expect(await over.json()).toEqual({ error: { code: 'RATE_LIMITED' } });
    }
  });
});
