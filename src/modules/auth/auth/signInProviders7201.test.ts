/**
 * #7201 (pins deferred from #7200) — the default sign-in provider as a unit: the order list holds exactly the
 * providers, `defaultLoginProvider()` follows the configured set (a half-configured provider counts as not configured),
 * and a label lookup for a name that is not a provider throws instead of rendering "Continue with undefined".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SIGN_IN_ORDER,
  SIGN_IN_PROVIDERS,
  SIGN_IN_PROVIDER_LABELS,
  defaultLoginProvider,
  signInLabelOf,
} from './signInProviders.js';

const ENV = {
  github: ['GITHUB_OAUTH_APP_CLIENT_ID', 'GITHUB_OAUTH_APP_CLIENT_SECRET'],
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  apple: ['APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'],
} as const;
type Provider = keyof typeof ENV;

/** `full` providers have every variable set; `partial` ones have only their first variable set; the rest none. */
function configure(full: Provider[], partial: Provider[] = []) {
  for (const [p, vars] of Object.entries(ENV) as [Provider, readonly string[]][]) {
    vars.forEach((v, i) => vi.stubEnv(v, full.includes(p) || (partial.includes(p) && i === 0) ? `x-${v}` : ''));
  }
}
afterEach(() => { vi.unstubAllEnvs(); });

describe('#7201 sign-in provider lists', () => {
  it('B-F2: DEFAULT_SIGN_IN_ORDER holds exactly the providers of SIGN_IN_PROVIDERS, each once, and each has a label', () => {
    expect([...DEFAULT_SIGN_IN_ORDER].sort()).toEqual([...SIGN_IN_PROVIDERS].sort());
    expect(new Set(DEFAULT_SIGN_IN_ORDER).size).toBe(DEFAULT_SIGN_IN_ORDER.length);
    expect(Object.keys(SIGN_IN_PROVIDER_LABELS).sort()).toEqual([...SIGN_IN_PROVIDERS].sort());
  });
});

describe('#7201 defaultLoginProvider()', () => {
  it.each([
    [[], 'email'],
    [['apple'], 'apple'],
    [['google'], 'google'],
    [['google', 'apple'], 'google'],
    [['github'], 'github'],
    [['github', 'google', 'apple'], 'github'],
  ] as [Provider[], string][])('configured %j → %s', (set, expected) => {
    configure(set);
    expect(defaultLoginProvider()).toBe(expected);
  });

  it('B-F4: a half-configured GitHub or Apple falls to the next provider', () => {
    configure(['google'], ['github']);
    expect(defaultLoginProvider()).toBe('google');
    configure(['google'], ['apple', 'github']);
    expect(defaultLoginProvider()).toBe('google');
    configure([], ['github', 'google', 'apple']);
    expect(defaultLoginProvider()).toBe('email');
    configure(['github'], ['apple']);
    expect(defaultLoginProvider()).toBe('github');
  });
});

describe('#7201 signInLabelOf', () => {
  it('B-F3: names every provider and throws for anything else', () => {
    for (const p of SIGN_IN_PROVIDERS) expect(signInLabelOf(p)).toBe(SIGN_IN_PROVIDER_LABELS[p]);
    for (const bad of ['email', 'gmail', 'constructor', '']) expect(() => signInLabelOf(bad), bad).toThrow(/not a sign-in provider/);
  });
});
