/**
 * #7198 (Blind F4 of #7192) — unit tests for `signInProviders.ts`: a provider is configured when every variable it
 * needs is set and non-empty; an empty string counts as unset for each provider.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SIGN_IN_ORDER,
  SIGN_IN_PROVIDERS,
  defaultLoginProvider,
  isSignInProviderConfigured,
  signInCapabilities,
  type SignInProvider,
} from './signInProviders.js';

const VARS: Record<SignInProvider, Record<string, string>> = {
  google: { GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' },
  apple: { APPLE_CLIENT_ID: 'a-id', APPLE_TEAM_ID: 'a-team', APPLE_KEY_ID: 'a-key', APPLE_PRIVATE_KEY: 'pem' },
  github: { GITHUB_OAUTH_APP_CLIENT_ID: 'gh-id', GITHUB_OAUTH_APP_CLIENT_SECRET: 'gh-secret' },
};
const ALL = Object.values(VARS).flatMap((v) => Object.keys(v));

/** Exactly `set` in the environment; every other provider variable unset. */
function env(set: Record<string, string> = {}) {
  for (const name of ALL) vi.stubEnv(name, set[name]);
}
const only = (...ps: SignInProvider[]) => Object.assign({}, ...ps.map((p) => VARS[p])) as Record<string, string>;

afterEach(() => vi.unstubAllEnvs());

describe('isSignInProviderConfigured', () => {
  it.each(SIGN_IN_PROVIDERS)('%s: configured only when every variable is set', (p) => {
    env();
    expect(isSignInProviderConfigured(p)).toBe(false);
    env(only(p));
    expect(isSignInProviderConfigured(p)).toBe(true);
    for (const name of Object.keys(VARS[p])) {
      const partial = { ...VARS[p] };
      delete partial[name];
      env(partial);
      expect(isSignInProviderConfigured(p), `without ${name}`).toBe(false);
    }
  });

  it.each(SIGN_IN_PROVIDERS)('%s: an empty string counts as unset, for each variable', (p) => {
    for (const name of Object.keys(VARS[p])) {
      env({ ...VARS[p], [name]: '' });
      expect(isSignInProviderConfigured(p), `${name}=''`).toBe(false);
    }
  });

  it('one provider being configured does not configure another', () => {
    env(only('google'));
    expect(SIGN_IN_PROVIDERS.filter(isSignInProviderConfigured)).toEqual(['google']);
  });
});

describe('signInCapabilities', () => {
  it('lists signin-<provider> for the configured ones, in SIGN_IN_PROVIDERS order, and nothing for the rest', () => {
    env();
    expect(signInCapabilities()).toEqual([]);
    env(only('github', 'apple'));
    expect(signInCapabilities()).toEqual(['signin-apple', 'signin-github']);
    env(only('github', 'apple', 'google'));
    expect(signInCapabilities()).toEqual(['signin-google', 'signin-apple', 'signin-github']);
  });

  it('an empty string leaves the provider out', () => {
    env({ ...only('google'), GOOGLE_CLIENT_SECRET: '' });
    expect(signInCapabilities()).toEqual([]);
  });
});

describe('defaultLoginProvider', () => {
  it('is the first configured provider in DEFAULT_SIGN_IN_ORDER, else email', () => {
    env();
    expect(defaultLoginProvider()).toBe('email');
    env(only('apple'));
    expect(defaultLoginProvider()).toBe('apple');
    env(only('apple', 'google'));
    expect(defaultLoginProvider()).toBe('google');
    env(only('apple', 'google', 'github'));
    expect(defaultLoginProvider()).toBe(DEFAULT_SIGN_IN_ORDER[0]);
  });
});
