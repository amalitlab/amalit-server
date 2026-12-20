/**
 * #7201 — pins on the sign-in provider lists and the default provider, deferred from #7200 (#7191).
 *
 * - B-F2: `DEFAULT_SIGN_IN_ORDER` is a second list beside `SIGN_IN_PROVIDERS`; both must name the same providers, or a
 *   provider added to one is never a default, or a default has no route.
 * - B-F3: the prompt's label lookup refuses a provider that has no label instead of rendering "Continue with
 *   undefined" (`signInProviderLabel`).
 * - B-F4: `defaultLoginProvider()` as a unit: the first CONFIGURED provider in the order GitHub, Google, Apple, else
 *   email, where a half-configured provider counts as not configured.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SIGN_IN_ORDER,
  SIGN_IN_PROVIDERS,
  SIGN_IN_PROVIDER_LABELS,
  defaultLoginProvider,
  signInProviderLabel,
  type SignInProvider,
} from './signInProviders.js';
import { SIGN_IN_PROVIDER_ENV, configureSignInProviders } from '../test/signInProviderEnv.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('#7201 B-F2 the provider lists agree', () => {
  it('DEFAULT_SIGN_IN_ORDER holds exactly the providers of SIGN_IN_PROVIDERS, each once', () => {
    expect(new Set(DEFAULT_SIGN_IN_ORDER).size).toBe(DEFAULT_SIGN_IN_ORDER.length);
    expect([...DEFAULT_SIGN_IN_ORDER].sort()).toEqual([...SIGN_IN_PROVIDERS].sort());
  });

  it('every provider has a label, and only providers do', () => {
    expect(Object.keys(SIGN_IN_PROVIDER_LABELS).sort()).toEqual([...SIGN_IN_PROVIDERS].sort());
  });

  it('the test env helper knows every provider', () => {
    expect(Object.keys(SIGN_IN_PROVIDER_ENV).sort()).toEqual([...SIGN_IN_PROVIDERS].sort());
  });
});

describe('#7201 B-F3 a provider without a label is refused, never rendered as undefined', () => {
  it('returns the label of each provider', () => {
    expect(SIGN_IN_PROVIDERS.map((p) => signInProviderLabel(p))).toEqual(SIGN_IN_PROVIDERS.map((p) => SIGN_IN_PROVIDER_LABELS[p]));
  });

  it.each([['gitlab'], ['email'], ['toString'], ['__proto__'], ['constructor'], ['']])('throws for %j', (id) => {
    expect(() => signInProviderLabel(id)).toThrow(/no label/);
  });
});

describe('#7201 B-F4 defaultLoginProvider()', () => {
  const cases: [string, SignInProvider[], string[], SignInProvider | 'email'][] = [
    ['none configured', [], [], 'email'],
    ['all configured', ['github', 'google', 'apple'], [], 'github'],
    ['GitHub only', ['github'], [], 'github'],
    ['Google and Apple', ['google', 'apple'], [], 'google'],
    ['Apple only', ['apple'], [], 'apple'],
    ['GitHub without its secret, and Google', ['github', 'google'], ['GITHUB_OAUTH_APP_CLIENT_SECRET'], 'google'],
    ['GitHub without its client id, and Apple', ['github', 'apple'], ['GITHUB_OAUTH_APP_CLIENT_ID'], 'apple'],
    ['Google without its secret, and Apple', ['google', 'apple'], ['GOOGLE_CLIENT_SECRET'], 'apple'],
    ['Apple without its private key, alone', ['apple'], ['APPLE_PRIVATE_KEY'], 'email'],
    ['Apple without its team id, alone', ['apple'], ['APPLE_TEAM_ID'], 'email'],
  ];
  it.each(cases)('%s', (_name, configured, missing, expected) => {
    configureSignInProviders(configured, missing);
    expect(defaultLoginProvider()).toBe(expected);
  });

  it('reads the environment on every call', () => {
    configureSignInProviders(['google']);
    expect(defaultLoginProvider()).toBe('google');
    configureSignInProviders(['github', 'google']);
    expect(defaultLoginProvider()).toBe('github');
  });
});
