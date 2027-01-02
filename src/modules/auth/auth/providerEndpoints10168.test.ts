/**
 * amalit-server#10168: the identity-provider stand-in seam. The default is the real address; a stand-in is honoured only outside production with both
 * variables right; a production boot refuses either variable. No database.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNoIdentityProviderStub, activeStubBase, providerUrl, resetProviderStubWarning, stubBase, STUB_FLAG, STUB_URL } from './providerEndpoints.js';
import { buildGoogleAuthUrl } from './google.js';
import { buildAppleAuthUrl } from './apple.js';
import { buildAuthUrl as buildGithubAuthUrl } from './github.js';

const REAL = {
  google: 'https://accounts.google.com/o/oauth2/v2/auth',
  apple: 'https://appleid.apple.com/auth/authorize',
  github: 'https://github.com/login/oauth/authorize',
} as const;
const STUB = 'http://127.0.0.1:18700';
const on = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NODE_ENV: 'test', [STUB_FLAG]: '1', [STUB_URL]: STUB, ...over });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); resetProviderStubWarning(); });

describe('#10168 the default is the real address', () => {
  it('no variable: every provider keeps its literal address, in the environment and in the three builders', () => {
    expect(providerUrl('google', REAL.google, { NODE_ENV: 'test' })).toBe(REAL.google);
    expect(providerUrl('github', REAL.github, {})).toBe(REAL.github);
    expect(activeStubBase({})).toBeNull();
    vi.stubEnv('GOOGLE_CLIENT_ID', 'g'); vi.stubEnv('APPLE_CLIENT_ID', 'a'); vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'h');
    vi.stubEnv(STUB_FLAG, ''); vi.stubEnv(STUB_URL, '');
    expect(buildGoogleAuthUrl('s', 'n')).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
    expect(buildAppleAuthUrl('s', 'n')).toMatch(/^https:\/\/appleid\.apple\.com\/auth\/authorize\?/);
    expect(buildGithubAuthUrl('s')).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  });
});

describe('#10168 a stand-in is honoured only outside production, with both variables right', () => {
  it('points each provider at <base>/<provider><real path>', () => {
    expect(providerUrl('google', REAL.google, on())).toBe(`${STUB}/google/o/oauth2/v2/auth`);
    expect(providerUrl('github', 'https://github.com/login/oauth/access_token', on())).toBe(`${STUB}/github/login/oauth/access_token`);
    expect(providerUrl('apple', 'https://appleid.apple.com/auth/keys', on())).toBe(`${STUB}/apple/auth/keys`);
    expect(`${providerUrl('github', 'https://api.github.com', on())}/user`).toBe(`${STUB}/github/user`); // a base with no path: no double slash
  });

  it('reaches the three builders through the environment', () => {
    vi.stubEnv('NODE_ENV', 'test'); vi.stubEnv(STUB_FLAG, '1'); vi.stubEnv(STUB_URL, STUB);
    vi.stubEnv('GOOGLE_CLIENT_ID', 'g'); vi.stubEnv('APPLE_CLIENT_ID', 'a'); vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'h');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(buildGoogleAuthUrl('s', 'n').startsWith(`${STUB}/google/o/oauth2/v2/auth?`)).toBe(true);
    expect(buildAppleAuthUrl('s', 'n').startsWith(`${STUB}/apple/auth/authorize?`)).toBe(true);
    expect(buildGithubAuthUrl('s').startsWith(`${STUB}/github/login/oauth/authorize?`)).toBe(true);
  });

  it('is never honoured under NODE_ENV=production, whatever the variables say, and no boot check is needed for that answer', () => {
    expect(providerUrl('google', REAL.google, on({ NODE_ENV: 'production' }))).toBe(REAL.google);
    expect(activeStubBase(on({ NODE_ENV: 'production' }))).toBeNull();
  });

  it.each([
    ['the flag alone', { [STUB_URL]: '' }],
    ['the address alone', { [STUB_FLAG]: '' }],
    ['a flag that is not exactly 1', { [STUB_FLAG]: 'true' }],
    ['an https address', { [STUB_URL]: 'https://127.0.0.1:18700' }],
    ['a public host', { [STUB_URL]: 'http://idp.example.com' }],
    ['another machine by address', { [STUB_URL]: 'http://10.0.0.5:18700' }],
    ['credentials in the address', { [STUB_URL]: 'http://u:p@127.0.0.1:18700' }],
    ['a query in the address', { [STUB_URL]: 'http://127.0.0.1:18700/?x=1' }],
  ])('is ignored, loudly, with %s: the real address stands', (_name, over) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(providerUrl('google', REAL.google, on(over))).toBe(REAL.google);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('identity.provider_stub'));
  });

  it('accepts a container service name (one label) and the loopback spellings, and nothing dotted or with a colon', () => {
    for (const ok of ['http://provider-stub:8090', 'http://localhost:1', 'http://127.0.0.1:1', 'http://[::1]:1']) expect(stubBase(ok), ok).not.toBeNull();
    for (const bad of ['http://a.b:1', 'http://8.8.8.8', 'http://[2001:db8::1]:1', '', undefined]) expect(stubBase(bad as string | undefined), String(bad)).toBeNull();
  });

  it('says loudly that a stand-in is active', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    providerUrl('google', REAL.google, on());
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/identity\.provider_stub: ACTIVE/));
  });
});

describe('#10168 a production boot refuses either variable', () => {
  it.each([
    ['both', { [STUB_FLAG]: '1', [STUB_URL]: STUB }],
    ['the flag', { [STUB_FLAG]: '1' }],
    ['the address', { [STUB_URL]: STUB }],
    ['a value that would be ignored anywhere else', { [STUB_FLAG]: '0' }],
  ])('throws with %s set', (_name, vars) => {
    expect(() => assertNoIdentityProviderStub({ NODE_ENV: 'production', ...vars })).toThrow(/Production refuses to boot with .* set/);
  });

  it('passes a production server with neither (or only empty values), and does nothing outside production', () => {
    expect(() => assertNoIdentityProviderStub({ NODE_ENV: 'production' })).not.toThrow();
    expect(() => assertNoIdentityProviderStub({ NODE_ENV: 'production', [STUB_FLAG]: '', [STUB_URL]: '' })).not.toThrow();
    expect(() => assertNoIdentityProviderStub({ NODE_ENV: 'test', [STUB_FLAG]: '1', [STUB_URL]: STUB })).not.toThrow();
  });
});
