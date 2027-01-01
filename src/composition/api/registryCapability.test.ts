/**
 * amalit-server#8928 (S12) — `GET /capabilities` carries `registry` when this server is set up to join a registry, and only then.
 * On an island the body is exactly today's list; answering never asks the registry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { mountCapabilitiesRoute } from './capabilities.js';
import { switchCapabilities } from '../../modules/auth/lib/signing/surface.js';
import { signInCapabilities } from '../../modules/auth/auth/signInProviders.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { setRegistryClientForTests } from '../../modules/fed/lib/registryClient.js';
import { fillFedSlots } from '../../modules/fed/fill.js';

const realFetch = globalThis.fetch;
let server: Server | undefined;
const outbound: string[] = [];

beforeEach(() => {
  outbound.length = 0;
  // Any outbound call the server makes goes through the global fetch: it fails the test. The test's own request uses realFetch.
  globalThis.fetch = (async (input: string | URL | Request) => {
    outbound.push(String(input instanceof Request ? input.url : input));
    throw new Error('GET /capabilities made an outbound call');
  }) as typeof fetch;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
});

async function joinRegistrySettings(): Promise<void> {
  const fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  expect(authNeeds.use('registryMode')()).toBe('registry');
}

async function get(): Promise<{ body: string; etag: string | null; cacheControl: string | null }> {
  const app = express();
  mountCapabilitiesRoute(app);
  server = httpServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const r = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/capabilities`);
  expect(r.status).toBe(200);
  const out = { body: await r.text(), etag: r.headers.get('etag'), cacheControl: r.headers.get('cache-control') };
  await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  return out;
}

describe('#8928 the registry capability token', () => {
  it('on an island the capabilities are exactly today\'s list', async () => {
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, undefined);
    const island = await get();
    expect(island.body).toBe(JSON.stringify({ capabilities: [...switchCapabilities(), ...signInCapabilities()] }));
    expect(JSON.parse(island.body).capabilities).not.toContain('registry');
  });

  it('in registry mode the list also holds `registry`, last, and the ETag differs from the island\'s', async () => {
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, undefined);
    const island = await get();
    await joinRegistrySettings();
    const joined = await get();
    expect(joined.body).toBe(JSON.stringify({ capabilities: [...JSON.parse(island.body).capabilities, 'registry'] }));
    expect(joined.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(joined.etag).not.toBe(island.etag);
    // Still public and cacheable: the token is a constant of the deployment.
    expect(joined.cacheControl).toBe('public, max-age=60');
  });

  it('a half-set configuration outside production is an island: no token', async () => {
    vi.stubEnv('REGISTRY_URL', 'https://registry.example.test');
    vi.stubEnv('REGISTRY_SERVER_ID', undefined);
    vi.stubEnv('REGISTRY_SERVER_KEYRING', undefined);
    expect(JSON.parse((await get()).body).capabilities).not.toContain('registry');
  });

  it('a server whose registryMode answers island (the memory-only server) leaves it out, whatever the settings say', async () => {
    await joinRegistrySettings();
    authNeeds.provide('registryMode', 'fed', () => 'island');
    expect(JSON.parse((await get()).body).capabilities).not.toContain('registry');
  });

  it('answering makes no outbound call', async () => {
    await joinRegistrySettings();
    await get();
    await get();
    expect(outbound).toEqual([]);
  });
});
