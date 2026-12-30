/** amalit-server#8923: joins the test process to a fake registry as server `eu`. Undo with `vi.unstubAllEnvs()`. */
import { FakeRegistry } from '@amalit/registry-client/fake';
import { vi } from 'vitest';
import { HERE } from './registryAccountFixture.js';

export async function joinRegistry(): Promise<FakeRegistry> {
  const fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: HERE });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', HERE);
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  return fake;
}
