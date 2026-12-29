/**
 * #9450: a provider sign-in callback override on another origin than BASE_URL is warned at boot and reported to a signed-in
 * caller, never refused. Only GitHub has an override (`GITHUB_OAUTH_APP_AUTH_CALLBACK_URL`); Google and Apple derive theirs
 * from BASE_URL. The warning names the provider and both origins and never a path, a query or a secret.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectProviderCallbacks, providerCallbackChecks, warnProviderCallbackOrigins } from './providerCallbackOrigins.js';

const OVERRIDE = 'GITHUB_OAUTH_APP_AUTH_CALLBACK_URL';
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('#9450 provider callback origins', () => {
  it('an override on another origin is a mismatch, reported as the provider and a boolean', () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    vi.stubEnv(OVERRIDE, 'https://old.example.com/auth/github/callback?x=secret');
    expect(providerCallbackChecks()).toEqual([{ provider: 'github', originMatchesBaseUrl: false }]);
  });

  it('an override on the same origin is reported as matching, and no override reports nothing', () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    vi.stubEnv(OVERRIDE, 'https://new.example.com/other/path');
    expect(providerCallbackChecks()).toEqual([{ provider: 'github', originMatchesBaseUrl: true }]);
    vi.stubEnv(OVERRIDE, undefined as unknown as string);
    delete process.env[OVERRIDE];
    expect(providerCallbackChecks()).toEqual([]);
  });

  it('a scheme, a port or a host that differs is another origin; a trailing slash and a default port are not', () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    for (const [url, matches] of [
      ['http://new.example.com/cb', false], ['https://new.example.com:8443/cb', false], ['https://NEW.example.com:443/cb', true],
      ['https://sub.new.example.com/cb', false], ['https://new.example.com/', true],
    ] as const) {
      vi.stubEnv(OVERRIDE, url);
      expect(providerCallbackChecks(), url).toEqual([{ provider: 'github', originMatchesBaseUrl: matches }]);
    }
  });

  it('a malformed or empty override does not throw and counts as a mismatch', () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    for (const bad of ['', 'not a url', '/auth/github/callback', 'javascript:alert(1)', 'https://']) {
      vi.stubEnv(OVERRIDE, bad);
      expect(() => providerCallbackChecks(), bad).not.toThrow();
      expect(providerCallbackChecks(), bad).toEqual([{ provider: 'github', originMatchesBaseUrl: false }]);
      expect(inspectProviderCallbacks()[0]!.overrideOrigin, bad).toBeNull();
    }
  });

  it('boot: one warning line per mismatching provider, with both origins and nothing else', () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com/ignored/path?q=1');
    vi.stubEnv(OVERRIDE, 'https://user:pw@old.example.com:8443/auth/github/callback?code=SECRET#frag');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    warnProviderCallbackOrigins();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('provider=github');
    expect(line).toContain('override_origin=https://old.example.com:8443');
    expect(line).toContain('base_origin=https://new.example.com');
    for (const leak of ['SECRET', 'pw', 'user', '/auth/github/callback', 'frag', 'ignored', 'q=1']) expect(line).not.toContain(leak);
  });

  it('boot: a malformed override warns the same way and never prints its value; same origin and none stay quiet', () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv(OVERRIDE, 'garbage-value-XYZ');
    expect(() => warnProviderCallbackOrigins()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('provider=github');
    expect(String(warn.mock.calls[0]![0])).not.toContain('XYZ');
    warn.mockClear();
    vi.stubEnv(OVERRIDE, 'https://new.example.com/auth/github/callback');
    warnProviderCallbackOrigins();
    delete process.env[OVERRIDE];
    warnProviderCallbackOrigins();
    expect(warn).not.toHaveBeenCalled();
  });
});
