/**
 * #7190 — the ONE definition of "this sign-in provider is configured", read by every surface that depends on it:
 *
 * - the `/auth/<provider>` start routes (`src/composition/server.ts`), which answer 503 for a provider that is not;
 * - the fresh-sign-in ceremony legs (`freshSignInRoutes.ts`), which refuse it;
 * - the OAuth sign-in prompt (`oauth.ts`, #2844), which offers only configured providers;
 * - `GET /capabilities` (#1925), which lists exactly the configured ones as `signin-<provider>` tokens, so the portal
 *   shows a button only for a provider whose route will not answer 503.
 *
 * Each provider is configured when every variable its round trip needs is set (non-empty): the start route builds the
 * authorization URL from the client id, and the callback needs the rest to exchange the code. A half-configured
 * provider counts as not configured, so it fails at the start, never mid-callback.
 *
 * The variables are read on every call. The routes therefore follow the process environment as it is at request time,
 * and `/capabilities`, which computes its body once at mount, reflects it as it was at boot; in production both are
 * the boot environment.
 */

import { isAppleConfigured } from './apple.js';
import { isGoogleConfigured } from './google.js';

/** The first-party social sign-in providers, in the order `/capabilities` lists them. */
export const SIGN_IN_PROVIDERS = ['google', 'apple', 'github'] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];

/**
 * GitHub sign-in: the OAuth App's client id (the authorization URL, `github.ts` `buildAuthUrl`) and its client secret
 * (the callback's code exchange, `github.ts` `exchangeCode`). Before #7190 `/auth/github` had no check at all and
 * redirected to GitHub with `client_id=undefined`.
 */
export function isGitHubConfigured(): boolean {
  return Boolean(process.env.GITHUB_OAUTH_APP_CLIENT_ID && process.env.GITHUB_OAUTH_APP_CLIENT_SECRET);
}

const CONFIGURED: Record<SignInProvider, () => boolean> = {
  google: isGoogleConfigured,
  apple: isAppleConfigured,
  github: isGitHubConfigured,
};

/** Whether `provider`'s sign-in can run on this deployment: its route serves it exactly when this is true. */
export function isSignInProviderConfigured(provider: SignInProvider): boolean {
  return CONFIGURED[provider]();
}

/**
 * #7190 — the `signin-<provider>` capability tokens of the configured providers, in {@link SIGN_IN_PROVIDERS} order.
 * A provider that is not configured is left out, never reported false, as for the deployment switches (#1925).
 */
export function signInCapabilities(): string[] {
  return SIGN_IN_PROVIDERS.filter(isSignInProviderConfigured).map((p) => `signin-${p}`);
}
