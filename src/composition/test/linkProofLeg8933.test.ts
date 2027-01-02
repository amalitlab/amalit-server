/**
 * amalit-server#8933 (S8b, item 1): the proof-only provider leg of accepting a link, over HTTP through the real provider callbacks, with
 * each provider's answers stubbed the way `freshSignInRoutes1631.test.ts` stubs them. The leg records who signed in at the provider and
 * redirects to the link page; it never looks up, links or creates a user, and mints no session.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const { createServer } = await import('../server.js');
const { db } = await import('../../shared/integrations/db/client.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { claimLinkProof, startLinkProofLeg, LINK_PROOF_RESULT_TTL_MS, LINK_PROOF_RESUME_PATH } = await import('../../modules/auth/lib/registry/linkProof.js');

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const realFetch = globalThis.fetch;
let server: Server | undefined;
let base: string;
const idp = {} as Record<'google' | 'apple', { key: CryptoKey; jwk: JWK }>;
let claims: Record<'google' | 'apple', Record<string, unknown>> = { google: {}, apple: {} };
let applePem = '';
let ghIdentity = { id: 4242, login: 'octo-alice', name: 'Alice', avatar_url: 'https://a.example/x.png' };

async function idToken(provider: 'google' | 'apple') {
  return new SignJWT({ ...claims[provider] })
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
  applePem = await exportPKCS8((await generateKeyPair('ES256', { extractable: true })).privateKey);
});

beforeEach(async () => {
  await cleanDb(db);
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
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const CEREMONY = h('the link ceremony secret');

/** Start a proof-only leg as `POST /auth/link/proof` does, then have the provider send the browser back to the callback. */
async function leg(provider: 'github' | 'google' | 'apple', ceremonyHash = CEREMONY) {
  const { redirect } = await startLinkProofLeg({ provider, ceremonyHash });
  const authorize = new URL(redirect);
  const state = authorize.searchParams.get('state')!;
  if (provider !== 'github' && !('nonce' in claims[provider])) {
    claims[provider] = { ...claims[provider], nonce: authorize.searchParams.get('nonce')! };
  }
  if (provider === 'github') return realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual' });
  if (provider === 'google') return realFetch(`${base}/auth/google/callback?code=c&state=${state}`, { redirect: 'manual' });
  // Apple form_posts cross-site: no cookie of this site arrives with it.
  return realFetch(`${base}/auth/apple/callback`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `code=c&state=${state}`,
  });
}

describe('#8933 the proof-only leg', () => {
  it('records the provider\'s account id and redirects to /auth/link?resume=1 (303, no-store), for each provider', async () => {
    claims.google = { sub: 'g-pat', email: 'pat@example.test', email_verified: true };
    claims.apple = { sub: 'a-pat', email: 'pat@example.test', email_verified: 'true' };
    for (const [provider, accountId, hash] of [['github', '4242', h('1')], ['google', 'g-pat', h('2')], ['apple', 'a-pat', h('3')]] as const) {
      const r = await leg(provider, hash);
      expect(r.status, provider).toBe(303);
      expect(r.headers.get('location')).toBe(LINK_PROOF_RESUME_PATH);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(await db.linkProofResult.findUnique({ where: { ceremonyHash: hash } }), provider).toMatchObject({ provider, accountId });
    }
  });

  it('never creates, links or signs in: a Google or Apple account whose verified email matches a user leaves it untouched, and no session is set', async () => {
    const pat = await db.user.create({ data: { handle: 'pat', email: 'pat@example.test', githubUsername: 'octo-alice' } });
    claims.google = { sub: 'g-pat', email: 'pat@example.test', email_verified: true };
    claims.apple = { sub: 'a-pat', email: 'pat@example.test', email_verified: 'true' };
    for (const provider of ['google', 'apple', 'github'] as const) {
      const r = await leg(provider, h(provider));
      expect(r.status).toBe(303);
      expect(r.headers.get('set-cookie'), provider).toBeNull();
    }
    expect(await db.user.findUniqueOrThrow({ where: { id: pat.id } })).toMatchObject({ googleId: null, appleId: null, githubId: null, githubUsername: 'octo-alice' });
    expect(await db.user.count()).toBe(1);
    expect(await db.authHandoffCode.count()).toBe(0);
  });

  it('the start writes a state with the ceremony hash and nothing that could sign in', async () => {
    const { redirect } = await startLinkProofLeg({ provider: 'google', ceremonyHash: CEREMONY });
    const state = new URL(redirect).searchParams.get('state')!;
    expect(await db.pendingLoginState.findUniqueOrThrow({ where: { state } })).toMatchObject({
      provider: 'google', linkProofHash: CEREMONY, returnTo: null, clientState: null, ceremonyNonceHash: null,
    });
  });

  it('a state with linkProofHash cannot carry return_to, client_state or a passkey ceremony hash (CHECK)', async () => {
    const row = { provider: 'github', redirect: '/', linkProofHash: CEREMONY, expiresAt: new Date(Date.now() + 60_000) };
    await expect(db.pendingLoginState.create({ data: { ...row, state: 's1', returnTo: '/oauth/authorize' } })).rejects.toThrow(/chk_pending_login_link_proof/);
    await expect(db.pendingLoginState.create({ data: { ...row, state: 's2', clientState: 'x' } })).rejects.toThrow(/chk_pending_login_link_proof/);
    await expect(db.pendingLoginState.create({ data: { ...row, state: 's3', ceremonyNonceHash: h('c') } })).rejects.toThrow(/chk_pending_login_link_proof/);
    await expect(db.pendingLoginState.create({ data: { ...row, state: 's4', linkProofHash: 'not-a-hash' } })).rejects.toThrow(/chk_pending_login_link_proof/);
  });

  it('the result is claimed once, and after five minutes it is gone', async () => {
    await leg('github');
    expect(await db.$transaction((tx) => claimLinkProof(tx, CEREMONY))).toEqual({ provider: 'github', accountId: '4242' });
    expect(await db.$transaction((tx) => claimLinkProof(tx, CEREMONY))).toBeNull();
    await leg('github');
    const row = await db.linkProofResult.findUniqueOrThrow({ where: { ceremonyHash: CEREMONY } });
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(LINK_PROOF_RESULT_TTL_MS);
    await db.linkProofResult.update({ where: { ceremonyHash: CEREMONY }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await db.$transaction((tx) => claimLinkProof(tx, CEREMONY))).toBeNull();
    expect(await db.linkProofResult.count()).toBe(0);
  });

  it('#10110 BLIND F11: a second leg of the same ceremony replaces the first one\'s result', async () => {
    await leg('github');
    ghIdentity = { ...ghIdentity, id: 5151 };
    await leg('github');
    expect(await db.linkProofResult.findMany()).toMatchObject([{ ceremonyHash: CEREMONY, provider: 'github', accountId: '5151' }]);
  });

  it('Apple\'s cross-site POST callback completes the leg without any cookie', async () => {
    claims.apple = { sub: 'a-pat' };
    const r = await leg('apple');
    expect(r.status).toBe(303);
    expect(await db.linkProofResult.findUnique({ where: { ceremonyHash: CEREMONY } })).toMatchObject({ provider: 'apple', accountId: 'a-pat' });
  });

  it('a state without linkProofHash takes the ordinary callback path (the island rule: callbacks unchanged)', async () => {
    claims.google = { sub: 'g-new', email: 'new@example.test', email_verified: true };
    const r = await realFetch(`${base}/auth/google?client_state=${'d'.repeat(64)}`, { redirect: 'manual' });
    const authorize = new URL(r.headers.get('location')!);
    claims.google = { ...claims.google, nonce: authorize.searchParams.get('nonce')! };
    const cb = await realFetch(`${base}/auth/google/callback?code=c&state=${authorize.searchParams.get('state')}`, { redirect: 'manual' });
    expect(cb.status).toBe(302);
    expect(await db.user.findFirst({ where: { googleId: 'g-new' } })).not.toBeNull();
    expect(await db.linkProofResult.count()).toBe(0);
  });
});
