/** amalit-server#8921 — the registry settings: all unset is an island; half set or malformed is refused in production. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateServerKeyPair } from '@amalit/registry-client';
import { activeRegistryConfig, assertProductionRegistryConfig, readRegistryConfig, registrySuspensionPolicy } from './registryConfig.js';

let first: Record<string, unknown>;
let second: Record<string, unknown>;
let third: Record<string, unknown>;
beforeAll(async () => {
  [first, second, third] = await Promise.all([1, 2, 3].map(async () => {
    const { privateJwk, kid } = await generateServerKeyPair();
    return { ...privateJwk, kid };
  }));
});
afterEach(() => { vi.restoreAllMocks(); });

const full = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  REGISTRY_URL: 'https://registry.example',
  REGISTRY_SERVER_ID: 'eu',
  REGISTRY_SERVER_KEYRING: JSON.stringify([first]),
  ...over,
});
const NAMES = ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING'] as const;
const PARTIAL = [[0], [1], [2], [0, 1], [0, 2], [1, 2]].map((set) => set.map((i) => NAMES[i]));
const only = (set: readonly string[]): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(full()).filter(([name]) => set.includes(name)));

const messageOf = (env: NodeJS.ProcessEnv): string => {
  try { readRegistryConfig(env); } catch (e) { return (e as Error).message; }
  throw new Error('not refused');
};

describe('#8921 registry settings', () => {
  it('all three unset is an island', () => {
    expect(readRegistryConfig({})).toBeNull();
    expect(readRegistryConfig({ REGISTRY_URL: ' ', REGISTRY_SERVER_ID: '' })).toBeNull();
  });

  it.each(PARTIAL)('with %s set and the rest missing, production refuses to boot and names what is missing', (...set) => {
    const env = { ...only(set), NODE_ENV: 'production' };
    expect(() => assertProductionRegistryConfig(env)).toThrow(/all set or all unset/);
    const message = messageOf(env);
    for (const name of NAMES) {
      expect(message.includes(name), name).toBe(!set.includes(name));
    }
    expect(() => activeRegistryConfig(env)).toThrow(/all set or all unset/);
  });

  it('outside production a half-set configuration warns and is an island', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = only(['REGISTRY_URL']);
    expect(() => assertProductionRegistryConfig(env)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(activeRegistryConfig(env)).toBeNull();
  });

  it('a whole configuration is read, and a keyring of two keys signs with the first', () => {
    const config = readRegistryConfig(full({ REGISTRY_URL: 'https://registry.example/', REGISTRY_SERVER_KEYRING: JSON.stringify([first, second]) }))!;
    expect(config).toMatchObject({ url: 'https://registry.example', serverId: 'eu' });
    expect(config.keys.map((k) => k.kid)).toEqual([first.kid, second.kid]);
    expect(config.keys[0].privateJwk.d).toBe(first.d);
  });

  it('http://localhost is allowed outside production only', () => {
    const env = full({ REGISTRY_URL: 'http://localhost:4100' });
    expect(readRegistryConfig(env)?.url).toBe('http://localhost:4100');
    expect(messageOf({ ...env, NODE_ENV: 'production' })).toContain('REGISTRY_URL');
    expect(messageOf(full({ REGISTRY_URL: 'http://registry.example' }))).toContain('REGISTRY_URL');
  });

  it.each(['not a url', 'ftp://registry.example', 'https://registry.example/v1', 'https://u:p@registry.example', 'https://registry.example?a=1'])(
    'the address %s is refused', (url) => {
      expect(messageOf(full({ REGISTRY_URL: url }))).toContain('REGISTRY_URL');
    });

  it.each(['a', 'eu', 'eu-1', 'a'.repeat(32)])('the server id %s is accepted', (id) => {
    expect(readRegistryConfig(full({ REGISTRY_SERVER_ID: id }))?.serverId).toBe(id);
  });
  it.each(['-eu', 'eu-', 'EU', 'e_u', 'a'.repeat(33)])('the server id %s is refused', (id) => {
    expect(messageOf(full({ REGISTRY_SERVER_ID: id }))).toContain('REGISTRY_SERVER_ID');
  });

  it('a keyring that is not one or two Ed25519 private JWKs under their thumbprints is refused', () => {
    const { d: _d, ...publicOnly } = first;
    const cases = [
      'not json', '{}', '[]', JSON.stringify([first, second, third]), '[null]', JSON.stringify([publicOnly]),
      JSON.stringify([{ ...first, crv: 'X25519' }]),
      JSON.stringify([{ ...first, d: 'short' }]),
      // The public half of one key with the private half of another.
      JSON.stringify([{ ...first, d: second.d }]),
      JSON.stringify([{ ...first, kid: second.kid }]),
      JSON.stringify([first, { ...second, kid: 'x' }]),
      JSON.stringify([first, first]),
    ];
    for (const keyring of cases) {
      expect(messageOf(full({ REGISTRY_SERVER_KEYRING: keyring })), keyring.slice(0, 12)).toContain('REGISTRY_SERVER_KEYRING');
    }
  });

  it('the message never holds a value', () => {
    const marker = 'MARKERsecretMARKER';
    for (const keyring of [marker, `["${marker}`, JSON.stringify([{ ...first, d: marker }]), JSON.stringify([{ ...first, kid: marker }])]) {
      expect(messageOf(full({ REGISTRY_SERVER_KEYRING: keyring }))).not.toContain('MARKER');
    }
    expect(messageOf(full({ REGISTRY_URL: `http://${marker}` }))).not.toMatch(/marker/i);
    expect(messageOf(full({ REGISTRY_SERVER_ID: marker }))).not.toContain(marker);
  });

  // #9288 item 2: the reader keeps its answer for as long as the three raw values (and NODE_ENV) stay what they were.
  describe('#9288 activeRegistryConfig keeps its answer while its inputs stand', () => {
    it('answers the same object for the same values, even from another env object', () => {
      const a = activeRegistryConfig(full());
      expect(a).not.toBeNull();
      expect(activeRegistryConfig(full())).toBe(a);
      expect(activeRegistryConfig(full({ REGISTRY_URL: ' https://registry.example ' }))).toBe(a);
    });

    it('answers anew when any one of the three values changes', () => {
      const a = activeRegistryConfig(full());
      const url = activeRegistryConfig(full({ REGISTRY_URL: 'https://other.example' }));
      expect(url).not.toBe(a);
      expect(url?.url).toBe('https://other.example');
      const id = activeRegistryConfig(full({ REGISTRY_SERVER_ID: 'us' }));
      expect(id?.serverId).toBe('us');
      const ring = activeRegistryConfig(full({ REGISTRY_SERVER_KEYRING: JSON.stringify([second]) }));
      expect(ring?.keys[0].kid).toBe(second.kid);
      expect(activeRegistryConfig(full())?.keys[0].kid).toBe(first.kid);
    });

    it('a value that becomes unset or malformed is not answered from the memory', () => {
      expect(activeRegistryConfig(full())).not.toBeNull();
      expect(activeRegistryConfig({})).toBeNull();
      expect(activeRegistryConfig(full())).not.toBeNull();
      expect(activeRegistryConfig(full({ REGISTRY_SERVER_KEYRING: 'not json' }))).toBeNull();
      expect(() => activeRegistryConfig({ ...full({ REGISTRY_SERVER_KEYRING: 'not json' }), NODE_ENV: 'production' })).toThrow(/REGISTRY_SERVER_KEYRING/);
    });

    it('NODE_ENV is an input: the same text is refused in production and allowed outside it', () => {
      const env = full({ REGISTRY_URL: 'http://localhost:4000' });
      expect(activeRegistryConfig(env)).not.toBeNull();
      expect(() => activeRegistryConfig({ ...env, NODE_ENV: 'production' })).toThrow(/https/);
      expect(activeRegistryConfig(env)).not.toBeNull();
    });
  });

  // #9316: one shared object holds the private keys; a caller that changed it would change every later answer.
  describe('#9316 activeRegistryConfig answers a frozen object', () => {
    it('the settings, the keyring, each key and its private JWK are frozen, and a caller that changes one changes nothing', () => {
      const a = activeRegistryConfig(full())!;
      expect(Object.isFrozen(a)).toBe(true);
      expect(Object.isFrozen(a.keys)).toBe(true);
      expect(Object.isFrozen(a.keys[0])).toBe(true);
      expect(Object.isFrozen(a.keys[0].privateJwk)).toBe(true);
      const d = a.keys[0].privateJwk.d;
      expect(() => { (a as { url: string }).url = 'https://evil.example'; }).toThrow(TypeError);
      expect(() => { (a.keys[0].privateJwk as { d: string }).d = 'x'; }).toThrow(TypeError);
      expect(() => { (a.keys as unknown[]).push({}); }).toThrow(TypeError);
      const next = activeRegistryConfig(full())!;
      expect(next).toBe(a);
      expect(next.url).toBe('https://registry.example');
      expect(next.keys[0].privateJwk.d).toBe(d);
      expect(next.keys).toHaveLength(1);
    });

    it('readRegistryConfig still answers a fresh object each time, so the script and the tests may change their own', () => {
      const a = readRegistryConfig(full())!;
      expect(readRegistryConfig(full())).not.toBe(a);
      expect(Object.isFrozen(a)).toBe(false);
    });
  });
});

describe('amalit-server#8929 REGISTRY_SUSPENSION_POLICY', () => {
  it('is block unless it says ignore (any case, trimmed)', () => {
    expect(registrySuspensionPolicy({})).toBe('block');
    expect(registrySuspensionPolicy({ REGISTRY_SUSPENSION_POLICY: 'block' })).toBe('block');
    expect(registrySuspensionPolicy({ REGISTRY_SUSPENSION_POLICY: ' Ignore ' })).toBe('ignore');
    expect(registrySuspensionPolicy({ REGISTRY_SUSPENSION_POLICY: 'nope' })).toBe('block');
  });

  it('a value that is neither refuses to boot production, and only warns elsewhere', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => assertProductionRegistryConfig({ NODE_ENV: 'production', REGISTRY_SUSPENSION_POLICY: 'nope' })).toThrow(/block or ignore/);
    expect(() => assertProductionRegistryConfig({ NODE_ENV: 'development', REGISTRY_SUSPENSION_POLICY: 'nope' })).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
