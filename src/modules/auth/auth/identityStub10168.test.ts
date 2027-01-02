/**
 * amalit-server#10168: the stand-in for the sign-in providers, answered to the server's OWN clients. The real `exchange*Code` / `verify*IdToken` /
 * `fetchUser` run against the stand-in through the address seam, so the stand-in is proven to be what the real verification accepts (issuer, audience,
 * nonce, signature against the key set it serves), not only self-consistent. Then the refusals that matter: a code is single-use, a token from another key or
 * for another audience or nonce is refused by the real verifier.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
// @ts-expect-error a plain ES module with no types, like the other e2e helpers
import { createIdentityStub } from '../../../../scripts/e2e/identity-stub.mjs';
import { exchangeGoogleCode, verifyGoogleIdToken } from './google.js';
import { exchangeAppleCode, verifyAppleIdToken } from './apple.js';
import { exchangeCode, fetchUser } from './github.js';
import { hashProviderNonce } from './providerNonce.js';

let server: Server; let base = '';
const control = (path: string, body?: unknown) => fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body) }).then((r) => r.json());
/** What the browser's authorize visit does: follow the stand-in's answer to the callback and return the code it carries. */
async function authorizeCode(provider: 'google' | 'github' | 'apple', nonce: string | null): Promise<string> {
  const path = { google: '/google/o/oauth2/v2/auth', github: '/github/login/oauth/authorize', apple: '/apple/auth/authorize' }[provider];
  const q = new URLSearchParams({ redirect_uri: 'http://127.0.0.1:1/cb', state: 's1', ...(nonce ? { nonce } : {}) });
  const res = await fetch(`${base}${path}?${q}`, { redirect: 'manual' });
  if (provider === 'apple') { expect(res.status).toBe(200); return /name="code" value="([0-9a-f]+)"/.exec(await res.text())![1]!; }
  expect(res.status).toBe(302);
  return new URL(res.headers.get('location')!).searchParams.get('code')!;
}

beforeAll(async () => {
  server = createIdentityStub();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv('NODE_ENV', 'test'); vi.stubEnv('E2E_IDENTITY_PROVIDER_STUB', '1'); vi.stubEnv('E2E_IDENTITY_PROVIDER_STUB_URL', base);
  vi.stubEnv('BASE_URL', 'http://127.0.0.1:4000');
  vi.stubEnv('GOOGLE_CLIENT_ID', 'g-client'); vi.stubEnv('GOOGLE_CLIENT_SECRET', 'g-secret');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'h-client'); vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'h-secret');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  vi.stubEnv('APPLE_CLIENT_ID', 'a-client'); vi.stubEnv('APPLE_TEAM_ID', 'TEAM000001'); vi.stubEnv('APPLE_KEY_ID', 'KEY0000001');
  vi.stubEnv('APPLE_PRIVATE_KEY', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await new Promise((r) => server.close(r)); });

describe('#10168 the stand-in, through the server\'s own clients', () => {
  it('Google: the real exchange and the real verifier accept the identity the stand-in was told, with the nonce bound', async () => {
    await control('/__stub/identity', { provider: 'google', sub: 'g-sub-77', email: 'Person@Example.test', name: 'Person' });
    const nonce = 'nonce-google-1';
    const identity = await verifyGoogleIdToken(await exchangeGoogleCode(await authorizeCode('google', nonce)), { bound: hashProviderNonce(nonce) });
    expect(identity).toMatchObject({ sub: 'g-sub-77', email: 'person@example.test', emailVerified: true });
  });

  it('Apple: the real exchange (with a client secret minted from a throwaway key) and the real verifier accept it', async () => {
    await control('/__stub/identity', { provider: 'apple', sub: 'a-sub-9', email: 'p@example.test' });
    const nonce = 'nonce-apple-1';
    const identity = await verifyAppleIdToken(await exchangeAppleCode(await authorizeCode('apple', nonce)), { bound: hashProviderNonce(nonce) });
    expect(identity).toMatchObject({ sub: 'a-sub-9', email: 'p@example.test' });
  });

  it('GitHub: the real exchange and the real user read return the account the stand-in was told', async () => {
    await control('/__stub/identity', { provider: 'github', sub: '424242', email: 'h@example.test', name: 'Hub' });
    const user = await fetchUser(await exchangeCode(await authorizeCode('github', null)));
    expect(user).toMatchObject({ id: 424242, name: 'Hub' });
  });

  it('a code is single-use: the second exchange is refused', async () => {
    const code = await authorizeCode('google', 'n2');
    await exchangeGoogleCode(code);
    await expect(exchangeGoogleCode(code)).rejects.toThrow(/invalid_grant/);
  });

  it('the real verifier refuses a wrong nonce, and a token for another audience', async () => {
    const token = await exchangeGoogleCode(await authorizeCode('google', 'the-real-one'));
    await expect(verifyGoogleIdToken(token, { bound: hashProviderNonce('another-one') })).rejects.toThrow();
    vi.stubEnv('GOOGLE_CLIENT_ID', 'someone-else');
    await expect(verifyGoogleIdToken(token, { bound: hashProviderNonce('the-real-one') })).rejects.toThrow();
    vi.stubEnv('GOOGLE_CLIENT_ID', 'g-client');
  });

  it('a token signed by another key is refused by the real verifier (the key set is the stand-in\'s own)', async () => {
    const other = createIdentityStub(); await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    try {
      const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
      const code = new URL((await fetch(`${otherBase}/google/o/oauth2/v2/auth?redirect_uri=http://127.0.0.1:1/cb&state=s&nonce=n3`, { redirect: 'manual' })).headers.get('location')!).searchParams.get('code')!;
      const foreign = (await (await fetch(`${otherBase}/google/token`, { method: 'POST', body: new URLSearchParams({ code, client_id: 'g-client' }) })).json() as { id_token: string }).id_token;
      await expect(verifyGoogleIdToken(foreign, { bound: hashProviderNonce('n3') })).rejects.toThrow();
    } finally { await new Promise((r) => other.close(r)); }
  });

  it('logs every provider call it answered, so a run can name them, and reset clears it', async () => {
    const log = (await control('/__stub/log')) as Array<{ provider: string; call: string }>;
    for (const p of ['google', 'apple', 'github']) expect(log.some((e) => e.provider === p), p).toBe(true);
    await control('/__stub/reset', {});
    expect(await control('/__stub/log')).toEqual([]);
  });
});
