/**
 * amalit-server#8950 (slice d of #7110, QAIG = a): the passkey ceremony pages say the deployment's brand name, and the
 * WebAuthn relying party's NAME follows it while its ID does not (cor:aut:040:06: the id is the registrable domain,
 * `PASSKEY_RP_ID`; changing it orphans every passkey).
 *
 * The brand is read once at boot, so each case sets the variable, resets the module registry and starts a server.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Each case boots a server on a freshly reset module registry; the first import chain is slow on a cold runner.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let server: Server | undefined;

async function boot(name: string | undefined) {
  vi.resetModules();
  vi.stubEnv('AMALIT_BRAND_NAME', name ?? '');
  vi.stubEnv('HADRON_BRAND_NAME', '');
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'https://sign.example.test');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('GITHUB_ORG', '');
  const { createServerOnCleanDb } = await import('./startServerFixture.js');
  server = httpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => { const r = await fetch(`${base}${path}`); return { status: r.status, text: await r.text() }; };
  const token = 'A'.repeat(43);
  const served = {
    register: await get('/passkeys/register'),
    revoke: await get('/passkeys/revoke'),
    script: await get('/passkeys/assets/ceremony.js'),
    cancel: await get(`/passkeys/cancel?token=${token}`),
    cancelRefused: await get('/passkeys/cancel?token=nope'),
  };
  return { served, base };
}

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('ceremony pages and script with another brand name', () => {
  it('serve every page and the script, none carrying Hadron or Amalit, each carrying the name', async () => {
    const { served } = await boot('Acme Memory');
    for (const [key, r] of Object.entries(served)) {
      expect([200, 400, 403], `${key} status`).toContain(r.status);
      expect(r.text, key).not.toMatch(/Hadron|Amalit/);
    }
    for (const key of ['register', 'revoke', 'cancel', 'cancelRefused'] as const) expect(served[key].text, key).toContain('Acme Memory');
    expect(served.script.text).toContain('Acme Memory');
    expect(served.register.text).not.toContain('<svg');
  });

  it('a name with markup in it is inert in the pages, and the script still parses with it as a string', async () => {
    const hostile = `Acme <b>&"'</b>\\`;
    const { served } = await boot(hostile);
    for (const key of ['register', 'revoke', 'cancel', 'cancelRefused'] as const) {
      expect(served[key].text, key).toContain('Acme &lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;');
      expect(served[key].text, key).not.toContain('<b>');
    }
    expect(() => new Function(served.script.text)).not.toThrow();
    expect(served.script.text).not.toContain('<b>');
    expect(served.script.text).toContain('Acme \\u003cb\\u003e');
  });
});

describe('ceremony pages with the default', () => {
  it('name Amalit and never Hadron, and keep the wordmark', async () => {
    const { served } = await boot(undefined);
    for (const [key, r] of Object.entries(served)) expect(r.text, key).not.toContain('Hadron');
    expect(served.register.text).toContain('approve changes on Amalit with');
    expect(served.register.text).toContain('<svg');
    expect(served.script.text).toContain('You are adding a passkey to the Amalit account @');
  });
});

describe('the WebAuthn relying party', () => {
  const binding = { userId: 'u', handle: 'ana', userHandle: Buffer.from('h'), excludeCredentialIds: [] };

  it('names the configured brand and keeps the id it was given', async () => {
    vi.resetModules();
    vi.stubEnv('AMALIT_BRAND_NAME', 'Acme Memory');
    const { creationOptions } = await import('../../modules/auth/api/passkeyCeremonyRoutes.js');
    expect(creationOptions('c'.repeat(24), binding, 'example.test').rp).toEqual({ id: 'example.test', name: 'Acme Memory' });
  });

  it('keeps the same id with the default and names Amalit', async () => {
    vi.resetModules();
    vi.stubEnv('AMALIT_BRAND_NAME', '');
    const { creationOptions } = await import('../../modules/auth/api/passkeyCeremonyRoutes.js');
    expect(creationOptions('c'.repeat(24), binding, 'example.test').rp).toEqual({ id: 'example.test', name: 'Amalit' });
  });
});
