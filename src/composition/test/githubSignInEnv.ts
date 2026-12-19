/**
 * #7198: GitHub sign-in answers 503 on `/auth/github` unless it is configured (client id AND secret, #7190), so a test
 * file that logs in through GitHub configures it for its run. `configureGitHubSignInEnv()` sets both variables and
 * returns the function that puts back what was there before (restored, not deleted, like any runner-provided value).
 *
 *   let restoreGitHubEnv: () => void;
 *   beforeAll(() => { restoreGitHubEnv = configureGitHubSignInEnv(); ... });
 *   afterAll(() => { restoreGitHubEnv(); ... });
 */
export const GITHUB_SIGN_IN_ENV = { GITHUB_OAUTH_APP_CLIENT_ID: 'gh-client-7190', GITHUB_OAUTH_APP_CLIENT_SECRET: 'gh-secret-7190' } as const;

export function configureGitHubSignInEnv(): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(GITHUB_SIGN_IN_ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  return () => {
    for (const k of Object.keys(GITHUB_SIGN_IN_ENV)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}
