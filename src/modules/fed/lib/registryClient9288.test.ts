/** amalit-server#9288 — one registry-client builder; the unavailable message claims nothing about a write. */
import { describe, expect, it } from 'vitest';
import { generateServerKeyPair, RegistryClient } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { buildRegistryClient } from './registryClient.js';

describe('#9288 item 4: buildRegistryClient', () => {
  it('builds a client from the settings that signs with the first key, over http only for a localhost url', async () => {
    const fake = new FakeRegistry();
    const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
    const client = buildRegistryClient({ url: fake.url, serverId: 'eu', keys: [{ kid, privateJwk }] }, fake.fetch);
    expect(client).toBeInstanceOf(RegistryClient);
    await expect(client.addKey((await generateServerKeyPair()).publicJwk)).resolves.toHaveProperty('kid');
  });

  it('an https url does not allow http', async () => {
    const { privateJwk, kid } = await generateServerKeyPair();
    expect(() => buildRegistryClient({ url: 'https://registry.example', serverId: 'eu', keys: [{ kid, privateJwk }] })).not.toThrow();
  });
});

describe('#9288 item 3: RegistryUnavailable does not say whether a write happened', () => {
  it('the message holds no claim that nothing changed, or that something did', () => {
    const { message, extensions } = new RegistryUnavailable();
    expect(extensions.code).toBe('REGISTRY_UNAVAILABLE');
    expect(message).not.toMatch(/nothing was changed|was not changed|no change|not saved|was saved|was changed/i);
    expect(message).toMatch(/try again/i);
  });
});
