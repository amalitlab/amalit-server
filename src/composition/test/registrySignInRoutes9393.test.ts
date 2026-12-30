/**
 * amalit-server#9393 — the answers of the email verify route on a server that has joined a registry (#8924), over real HTTP: a
 * sign-up the registry cannot serve is 503 REGISTRY_UNAVAILABLE and leaves the link unspent; the 400 answers of the route are
 * unchanged and each names why the link is or is not spent.
 */
import { createHash } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { createServer } from '../server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { readMagicLink } from '../../modules/auth/auth/email.js';
import { setRegistryClientForTests } from '../../modules/fed/lib/registryClient.js';
import { fillFedSlots } from '../../modules/fed/fill.js';

const realFetch = globalThis.fetch;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
let server: Server;
let base: string;
let fake: FakeRegistry;

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  // The fake answers the registry's address; every other address is the real network, as in the other route tests.
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    return url.startsWith(fake.url) ? fake.fetch(input, init) : realFetch(input, init);
  });
  fillFedSlots();
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

const verify = (query: string) => realFetch(`${base}/auth/email/verify?${query}`, { redirect: 'manual' });
async function link(email: string, bound = true) {
  const token = generateId() + generateId();
  await db.emailVerificationToken.create({ data: { email, token, expiresAt: new Date(Date.now() + 600_000), clientStateHash: bound ? sha('nonce') : null } });
  return token;
}

describe('the email verify route on a server that has joined a registry', () => {
  it('a new account with the registry down is 503 REGISTRY_UNAVAILABLE, creates nothing and leaves the link unspent', async () => {
    const token = await link('down9393@example.test');
    fake.setDown(true);
    const res = await verify(`token=${token}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: expect.any(String), code: 'REGISTRY_UNAVAILABLE' });
    expect(await db.user.count({ where: { email: 'down9393@example.test' } })).toBe(0);
    expect(await db.principal.count()).toBe(0);
    expect(await readMagicLink(token, db)).not.toBeNull();
    // and the same link signs up once the registry is back
    fake.setDown(false);
    expect((await verify(`token=${token}`)).status).toBe(302);
    expect(await db.user.count({ where: { email: 'down9393@example.test' } })).toBe(1);
  });

  it('an existing account signs in with the registry down: a 302, no registry call', async () => {
    const first = await link('there9393@example.test');
    expect((await verify(`token=${first}`)).status).toBe(302);
    fake.setDown(true);
    const calls = fake.calls().length;
    const res = await verify(`token=${await link('there9393@example.test')}`);
    expect(res.status).toBe(302);
    expect(fake.calls().length).toBe(calls);
  });

  it('a request with no token is 400 "Missing token"', async () => {
    const res = await verify('');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Missing token' });
  });

  it('an unknown token is 400 and calls nobody', async () => {
    const calls = fake.calls().length;
    const res = await verify('token=nope9393');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid or expired token' });
    expect(fake.calls().length).toBe(calls);
  });

  it('a return_to that is not a server-local path is 400 before the link is spent', async () => {
    const token = await link('ret9393@example.test');
    const res = await verify(`token=${token}&return_to=${encodeURIComponent('https://evil.example')}`);
    expect(res.status).toBe(400);
    expect(await readMagicLink(token, db)).not.toBeNull();
    expect(await db.user.count({ where: { email: 'ret9393@example.test' } })).toBe(0);
  });

  it('a link with no client binding and no return_to is 400, spends the link and claims no name', async () => {
    const token = await link('unbound9393@example.test', false);
    const calls = fake.calls().length;
    const res = await verify(`token=${token}`);
    expect(res.status).toBe(400);
    expect(await readMagicLink(token, db)).toBeNull();
    expect(await db.user.count({ where: { email: 'unbound9393@example.test' } })).toBe(0);
    expect(fake.calls().length).toBe(calls);
  });
});
