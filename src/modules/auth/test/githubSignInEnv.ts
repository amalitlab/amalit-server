import { vi } from 'vitest';

/**
 * #7201 — configures GitHub sign-in for one test: `/auth/github` and the OAuth authorize default serve GitHub only
 * where both the client id and the secret are set (#7190, #7191), and the test environment sets neither. The caller
 * restores with `vi.unstubAllEnvs()` (an `afterEach`).
 */
export function stubGitHubSignIn(): void {
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client-7191');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret-7191');
}
