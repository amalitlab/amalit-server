/** amalit-server#8921 — the key script: `new` calls nothing; `add` and `retire` act at the registry. */
import { createHash } from 'node:crypto';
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

describe('#8921 admin:registry-key', () => {
  it('new prints a pair whose kid is the thumbprint, and makes no call', async () => {
    const { code, out } = await run(['new'], {}, noCall);
    expect(code).toBe(0);
    const [publicJwk, privateJwk] = out.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
    const thumbprint = createHash('sha256').update(JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x: publicJwk.x })).digest('base64url');
    expect(publicJwk.kid).toBe(thumbprint);
    expect(publicJwk).not.toHaveProperty('d');
    expect(privateJwk).toMatchObject({ kid: thumbprint, x: publicJwk.x });
    expect(privateJwk.d).toBeTruthy();
  });

  it('add registers the second key, signed with the first; retire then retires the first', async () => {
    const { fake, first, envWith } = await joined();
    const next = await generateServerKeyPair();
    const second = { ...next.privateJwk, kid: next.kid };

    expect(await run(['add'], envWith([first, second]), fake.fetch)).toMatchObject({ code: 0 });
    expect(fake.directory().servers[0].keys.map((k) => k.kid)).toContain(next.kid);

    const retired = await run(['retire', '--kid', first.kid], envWith([second, first]), fake.fetch);
    expect(retired.code).toBe(0);
    expect(retired.out.join('\n')).toContain(first.kid);
    expect(fake.directory().servers[0].keys.find((k) => k.kid === first.kid)).toMatchObject({ state: 'retired' });
  });

  it('retire refuses the key that signs while a second one is in the keyring, and calls nothing', async () => {
    const { first, envWith } = await joined();
    const next = await generateServerKeyPair();
    const { code, out } = await run(['retire', '--kid', first.kid], envWith([first, { ...next.privateJwk, kid: next.kid }]), noCall);
    expect(code).toBe(1);
    expect(out.join(' ')).toContain('first');
  });

  it('retire of the last active key (the signing one, a one-key keyring) is refused here, before the registry can say LAST_ACTIVE_KEY (#9288)', async () => {
    const { first, envWith } = await joined();
    const { code, out } = await run(['retire', '--kid', first.kid], envWith([first]), noCall);
    expect(code).toBe(1);
    expect(out.join(' ')).toContain('first');
    expect(out).not.toContain('LAST_ACTIVE_KEY');
  });

  it('add with one key, an island, and a malformed keyring each say so and call nothing', async () => {
    const { first, envWith } = await joined();
    expect((await run(['add'], envWith([first]), noCall)).out[0]).toContain('one key');
    expect((await run(['add'], {}, noCall)).out[0]).toContain('unset');
    const bad = await run(['add'], envWith(['MARKER']), noCall);
    expect(bad.code).toBe(1);
    expect(bad.out.join(' ')).not.toContain('MARKER');
    expect(bad.out.join(' ')).toContain('REGISTRY_SERVER_KEYRING');
  });

  it.each([[[]], [['retire']], [['retire', '--kid']], [['add', 'x']], [['list']]])('%j prints the usage', async (argv) => {
    expect(await run(argv, {}, noCall)).toMatchObject({ code: 2 });
  });
});
