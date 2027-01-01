/** amalit-server#9316 — the client's own pins: the registry's LAST_ACTIVE_KEY answer, and no http for an https address. */
import { describe, expect, it } from 'vitest';
import { generateServerKeyPair, RegistryClientError } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { buildRegistryClient } from './registryClient.js';

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; } catch (e) { if (e instanceof RegistryClientError) return e.code; throw e; }
  return 'NO_ERROR';
};

describe('#9316 the registry refuses to retire its last active key, and the client says so', () => {
  it('a registry holding the signing key and one other active key lets the other go, then refuses the last', async () => {
    const fake = new FakeRegistry();
    const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
    const client = buildRegistryClient({ url: fake.url, serverId: 'eu', keys: [{ kid, privateJwk }] }, fake.fetch);
    const other = await generateServerKeyPair();
    await client.addKey(other.publicJwk);
    const active = () => fake.directory().servers[0].keys.filter((k) => k.state === 'active').map((k) => k.kid).sort();
    expect(active()).toEqual([kid, other.kid].sort());

    await expect(client.retireKey(other.kid)).resolves.toBeUndefined();
    expect(active()).toEqual([kid]);
    // The signing key is now the only active one: the registry's own refusal, which the script can no longer reach (it refuses the signing key first).
    expect(await codeOf(client.retireKey(kid))).toBe('LAST_ACTIVE_KEY');
    expect(active()).toEqual([kid]);
  });
});

describe('#9316 buildRegistryClient: http only for a localhost address', () => {
  it('an https address sends its requests over https', async () => {
    const { privateJwk, kid } = await generateServerKeyPair();
    const seen: string[] = [];
    const spy: typeof fetch = async (input) => { seen.push(String(input instanceof Request ? input.url : input)); throw new Error('stop'); };
    const client = buildRegistryClient({ url: 'https://registry.example', serverId: 'eu', keys: [{ kid, privateJwk }] }, spy);
    await client.directory().catch(() => undefined);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((u) => u.startsWith('https://registry.example/'))).toBe(true);
  });

  it('an http address that is not localhost is refused, whoever hands it over', async () => {
    const { privateJwk, kid } = await generateServerKeyPair();
    expect(() => buildRegistryClient({ url: 'http://registry.example', serverId: 'eu', keys: [{ kid, privateJwk }] })).toThrow();
  });

  it('an http address on localhost is built (the settings admit it outside production)', async () => {
    const { privateJwk, kid } = await generateServerKeyPair();
    expect(() => buildRegistryClient({ url: 'http://localhost:4010', serverId: 'eu', keys: [{ kid, privateJwk }] })).not.toThrow();
  });
});
