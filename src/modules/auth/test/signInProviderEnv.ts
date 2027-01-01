/**
 * #7201 (B-F5) — the sign-in provider environment for tests, in one place.
 *
 * Whether a provider is configured is read from the process environment on every request (`signInProviders.ts`,
 * #7190), and the default provider of `GET /oauth/authorize` is the first configured one (#7191). The test
 * environment configures none, so a test that expects the GitHub bounce or the GitHub main button configures GitHub
 * with {@link stubGitHubSignIn}; a test that needs an exact set uses {@link configureSignInProviders}.
 *
 * Both stub through `vi.stubEnv`; the caller undoes them with `vi.unstubAllEnvs()` (an `afterEach`).
 */
import { vi } from 'vitest';
import type { SignInProvider } from '../auth/signInProviders.js';

/** Every variable each provider's round trip needs (`isGitHubConfigured`, `isGoogleConfigured`, `isAppleConfigured`). */
export const SIGN_IN_PROVIDER_ENV: Readonly<Record<SignInProvider, readonly string[]>> = {
  github: ['GITHUB_OAUTH_APP_CLIENT_ID', 'GITHUB_OAUTH_APP_CLIENT_SECRET'],
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  apple: ['APPLE_CLIENT_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'],
};

/** Configure GitHub sign-in (both variables set); the other providers' variables are left as they are. */
export function stubGitHubSignIn(): void {
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client-7191');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret-7191');
}

/**
 * Exactly `configured` are configured: every variable of theirs is set, every variable of every other provider is
 * empty. `missing` names variables to leave empty even so, for a half-configured provider.
 */
export function configureSignInProviders(configured: readonly SignInProvider[], missing: readonly string[] = []): void {
  for (const [provider, vars] of Object.entries(SIGN_IN_PROVIDER_ENV) as [SignInProvider, readonly string[]][]) {
    for (const v of vars) vi.stubEnv(v, configured.includes(provider) && !missing.includes(v) ? `x-${v}` : '');
  }
}
