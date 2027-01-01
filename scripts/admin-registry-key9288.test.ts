/** amalit-server#9288 — the key script: retire never touches the signing key; the `.env` load is pinned. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateServerKeyPair } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { runRegistryKeyCommand } from './admin-registry-key.js';

const noCall: typeof fetch = async () => { throw new Error('a call was made'); };

async function run(argv: string[], env: NodeJS.ProcessEnv, fetch: typeof globalThis.fetch) {
  const out: string[] = [];
  const code = await runRegistryKeyCommand(argv, { env, fetch, out: (line) => out.push(line) });
  return { code, out };
}

async function joined() {
  const fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  const first = { ...privateJwk, kid };
  const envWith = (keys: unknown[]) => ({
    REGISTRY_URL: fake.url, REGISTRY_SERVER_ID: 'eu', REGISTRY_SERVER_KEYRING: JSON.stringify(keys),
  });
  return { fake, first, envWith };
}

describe('#9288 item 1: retire refuses the signing key whatever the keyring holds', () => {
  it('a one-key keyring: refused, and the registry is not called', async () => {
    const { first, envWith } = await joined();
    const { code, out } = await run(['retire', '--kid', first.kid], envWith([first]), noCall);
    expect(code).toBe(1);
    expect(out.join(' ')).toContain('first');
  });

  it('a one-key keyring: the refusal says it is the only key and what to do first (#9316)', async () => {
    const { first, envWith } = await joined();
    const { out } = await run(['retire', '--kid', first.kid], envWith([first]), noCall);
    expect(out.join(' ')).toMatch(/only one/);
    expect(out.join(' ')).toMatch(/second key/);
    expect(out.join(' ')).not.toMatch(/Move the new key first/);
  });

  it('the script loads the registry client only inside the command, after the entry has read .env (#9316)', () => {
    const source = readFileSync(resolve('scripts/admin-registry-key.ts'), 'utf8');
    expect(source).not.toMatch(/^import[^\n]*registryClient/m);
    expect(source).toMatch(/await import\('\.\.\/src\/modules\/fed\/lib\/registryClient\.js'\)/);
  });

  it('a one-key keyring: the registry sees no request and keeps the key active', async () => {
    const { fake, first, envWith } = await joined();
    let calls = 0;
    const counting: typeof fetch = (...args) => { calls += 1; return fake.fetch(...args); };
    await run(['retire', '--kid', first.kid], envWith([first]), counting);
    expect(calls).toBe(0);
    expect(fake.directory().servers[0].keys.find((k) => k.kid === first.kid)).toMatchObject({ state: 'active' });
  });

  it('a two-key keyring: still refused, no call', async () => {
    const { first, envWith } = await joined();
    const next = await generateServerKeyPair();
    const { code } = await run(['retire', '--kid', first.kid], envWith([first, { ...next.privateJwk, kid: next.kid }]), noCall);
    expect(code).toBe(1);
  });

  it('the second key can be retired, and a kid the registry does not hold prints the registry\'s code', async () => {
    const { fake, first, envWith } = await joined();
    const next = await generateServerKeyPair();
    const second = { ...next.privateJwk, kid: next.kid };
    expect(await run(['add'], envWith([first, second]), fake.fetch)).toMatchObject({ code: 0 });
    const stranger = await generateServerKeyPair();
    expect(await run(['retire', '--kid', stranger.kid], envWith([first, second]), fake.fetch)).toEqual({ code: 1, out: ['BAD_REQUEST'] });
    expect(await run(['retire', '--kid', second.kid], envWith([first, second]), fake.fetch)).toMatchObject({ code: 0 });
    expect(fake.directory().servers[0].keys.find((k) => k.kid === second.kid)).toMatchObject({ state: 'retired' });
  });
});

// Cost, said plainly (#9316): this one starts `tsx` as a child process (about 90 s on a loaded machine, hence its timeout) and needs
// `node_modules/.bin/tsx` at the repository root. It stays: it is the only test that runs the script as the command line does.
describe('#9288 item 6: the script loads `.env` from its working directory', () => {
  it('a `.env` in the working directory supplies the settings (a throwaway directory, never the repo\'s)', async () => {
    const { privateJwk, kid } = await generateServerKeyPair();
    const dir = mkdtempSync(join(tmpdir(), 'registry-key-env-'));
    try {
      writeFileSync(join(dir, '.env'), [
        'REGISTRY_URL=https://registry.invalid',
        'REGISTRY_SERVER_ID=eu',
        `REGISTRY_SERVER_KEYRING=${JSON.stringify([{ ...privateJwk, kid }])}`,
      ].join('\n'));
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('REGISTRY_')));
      const run1 = spawnSync(resolve('node_modules/.bin/tsx'), [resolve('scripts/admin-registry-key.ts'), 'add'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
      // One key: `add` stops before any call and says so. An unloaded `.env` would say the settings are unset.
      expect(run1.stdout).toContain('holds one key');
      expect(run1.stdout).not.toContain('unset');
      expect(run1.stdout + run1.stderr).not.toContain(privateJwk.d as string);
      expect(run1.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
