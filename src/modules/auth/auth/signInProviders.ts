/**
 * #7190 — the ONE definition of "this sign-in provider is configured", read by every surface that depends on it:
 *
 * - the `/auth/<provider>` start routes (`src/composition/server.ts`), which answer 503 for a provider that is not;
 * - the fresh-sign-in ceremony legs (`freshSignInRoutes.ts`), which refuse it;
 * - the OAuth sign-in prompt (`oauth.ts`, #2844), which offers only configured providers;
 * - the OAuth authorization flow's default provider (`oauth.ts`, #7191), {@link defaultLoginProvider};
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

/** The display name of each provider, as its "Continue with …" button shows it. */
export const SIGN_IN_PROVIDER_LABELS: Record<SignInProvider, string> = { google: 'Google', apple: 'Apple', github: 'GitHub' };

/** #7201 — narrows a string to a {@link SignInProvider}, so a label lookup never indexes with an unchecked key. */
export function isSignInProvider(value: string): value is SignInProvider {
  return (SIGN_IN_PROVIDERS as readonly string[]).includes(value);
}

/**
 * #7201 — the "Continue with …" label of `provider`. A name that is not a sign-in provider throws, so a missing label
 * can never render as "Continue with undefined".
 */
export function signInLabelOf(provider: string): string {
  if (!isSignInProvider(provider)) throw new Error(`not a sign-in provider: ${provider}`);
  return SIGN_IN_PROVIDER_LABELS[provider];
}

/**
 * #7191 — the order in which a sign-in that names no provider picks one. GitHub first keeps the default every
 * deployment with GitHub had before (Logan's ruling on #7191).
 */
export const DEFAULT_SIGN_IN_ORDER: readonly SignInProvider[] = ['github', 'google', 'apple'];

/**
 * #7191 — the provider `GET /oauth/authorize` uses when the request names none (`hadron login`, an MCP connector):
 * the first configured one in {@link DEFAULT_SIGN_IN_ORDER}, else `'email'`, which needs no identity provider. Read per
 * request, like {@link isSignInProviderConfigured}, so it never names a provider whose route answers 503. A provider
 * the request names explicitly is never replaced by this default.
 */
export function defaultLoginProvider(): SignInProvider | 'email' {
  return DEFAULT_SIGN_IN_ORDER.find(isSignInProviderConfigured) ?? 'email';
}
