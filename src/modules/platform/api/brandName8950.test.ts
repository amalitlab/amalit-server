/**
 * amalit-server#8950 (slice d of #7110, QAIG = a): the grant signing pages and the Slack usage text say the
 * deployment's brand name; the grant sentence the platform's act template writes does not (a named exception).
 *
 * The exception (cor:acl:140:02, :07): "Amalit does not enforce this act" is a database row written at deploy by
 * `scripts/db/upsert-actions.ts`. The spec records the sentence word for word and says it changes only with a release,
 * so a deployment setting must not reach it. The pages' own line, "Amalit did not write or check this text", is
 * ordinary page text and follows the setting.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Each case boots a server on a freshly reset module registry; the first import chain is slow on a cold runner.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let server: Server | undefined;

async function boot(name: string | undefined) {
  vi.resetModules();
  vi.stubEnv('AMALIT_BRAND_NAME', name ?? '');
  vi.stubEnv('HADRON_BRAND_NAME', '');
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'https://sign.example.test');
  const { createServerOnCleanDb } = await import('../../../composition/test/startServerFixture.js');
  server = httpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => (await fetch(`${base}${path}`)).text();
  return {
    pages: {
      grantPage: await get('/grant-signing/g1'),
      grantScript: await get('/grant-signing/ceremony.js'),
      selectionPage: await get('/grant-selection-signing/g1'),
      selectionScript: await get('/grant-selection-signing/ceremony.js'),
    },
  };
}

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('the grant signing pages', () => {
  it('with another name: no Hadron, no Amalit, the name in the scripts and the header', async () => {
    const { pages } = await boot('Acme Memory');
    for (const [key, text] of Object.entries(pages)) expect(text, key).not.toMatch(/Hadron|Amalit/);
    expect(pages.grantPage).toContain('Acme Memory');
    expect(pages.grantScript).toContain('Acme Memory did not write or check this text.');
    expect(pages.selectionScript).toContain('(Acme Memory did not write or check it)');
  });

  it('a name with markup in it cannot break out of the script strings', async () => {
    const { pages } = await boot(`Acme' + alert(1) + '</script><b>"`);
    for (const key of ['grantScript', 'selectionScript'] as const) {
      expect(() => new Function(pages[key]), key).not.toThrow();
      expect(pages[key], key).not.toContain('</script><b>');
      expect(pages[key], key).not.toContain("Acme' +");
    }
    expect(pages.grantPage).not.toContain('<b>');
  });

  it('with the default: Amalit, as before', async () => {
    const { pages } = await boot(undefined);
    expect(pages.grantScript).toContain('Amalit did not write or check this text.');
    expect(pages.selectionScript).toContain('(Amalit did not write or check it)');
    for (const [key, text] of Object.entries(pages)) expect(text, key).not.toContain('Hadron');
  });
});

describe('the grant sentence is the named exception', () => {
  it('the act template keeps "Amalit does not enforce this act" and does not read the setting', () => {
    const src = readFileSync(new URL('../lib/grants/actions.ts', import.meta.url), 'utf8');
    expect(src).toContain('Amalit does not enforce this act. The exact words: {act}');
    expect(src).not.toMatch(/brandName|BRAND_NAME/);
  });
});

describe('the Slack usage text', () => {
  it('names the configured brand on every line, with the right article, and the default is unchanged', async () => {
    vi.resetModules();
    vi.stubEnv('AMALIT_BRAND_NAME', 'Acme Memory');
    const { usageText } = await import('./slackEvents.js');
    const text = usageText('/amalit');
    expect(text).not.toMatch(/Hadron|Amalit /);
    expect(text).toContain('*Acme Memory* — commands:');
    expect(text).toContain('find and run an Acme Memory task');
    vi.resetModules();
    vi.stubEnv('AMALIT_BRAND_NAME', 'Mentor Co');
    const other = (await import('./slackEvents.js')).usageText('/amalit');
    expect(other).toContain('find and run a Mentor Co task');
    vi.resetModules();
    vi.stubEnv('AMALIT_BRAND_NAME', '');
    const def = (await import('./slackEvents.js')).usageText('/amalit');
    expect(def).toContain('*Amalit* — commands:');
    expect(def).toContain('search your Amalit memories');
    expect(def).toContain('find and run an Amalit task');
  });

  it('escapes the three characters Slack reads as control characters', async () => {
    vi.resetModules();
    vi.stubEnv('AMALIT_BRAND_NAME', 'A<!channel>&B');
    const { usageText } = await import('./slackEvents.js');
    expect(usageText('/amalit')).toContain('*A&lt;!channel&gt;&amp;B*');
    expect(usageText('/amalit')).not.toContain('<!channel>');
  });
});
