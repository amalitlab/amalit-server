import { getProjectBaseUrl } from '../../../shared/lib/baseUrl.js';

/**
 * #9450: the provider sign-in callbacks that can be set apart from BASE_URL, checked against BASE_URL's origin.
 *
 * Only GitHub has such an override (`GITHUB_OAUTH_APP_AUTH_CALLBACK_URL`, read at `auth/github.ts`); Google's and Apple's
 * callbacks are always built from BASE_URL. A deployment that changed host and kept the old override sends the sign-in to the
 * old host, where the browser-bound confirmation cookie does not exist, so the ceremony cannot finish and the page shows
 * nothing. The server only warns and reports: the override stays a capability (a deployment may front GitHub's callback on
 * another host on purpose), and a boot refusal on an env value is the crash-loop class of #3236. The provider's own
 * registration (the redirect URIs on GitHub's, Google's and Apple's side) cannot be read from here.
 *
 * What is shown: the provider and both origins at boot (never a path, a query, a credential or a malformed value); to a signed-in
 * caller only the provider and a boolean (`providerCallbackChecks`), never a URL.
 */

export interface ProviderCallbackInspection {
  provider: string;
  /** The override's origin; null when it is set but is not an http(s) URL (empty included). */
  overrideOrigin: string | null;
  /** BASE_URL's origin (or the local default's); null when it cannot be read as one. */
  baseOrigin: string | null;
  originMatchesBaseUrl: boolean;
}

/** The origin of an http(s) URL, or null for anything else. Nothing of the input is kept or thrown. */
function originOf(value: string): string | null {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname ? u.origin : null;
  } catch {
    return null;
  }
}

/** The providers whose callback is overridden by an env value, with the comparison. A provider with no override is not listed. */
export function inspectProviderCallbacks(): ProviderCallbackInspection[] {
  const raw = process.env.GITHUB_OAUTH_APP_AUTH_CALLBACK_URL;
  if (raw === undefined) return [];
  const overrideOrigin = originOf(raw);
  const baseOrigin = originOf(getProjectBaseUrl());
  // BASE_URL's own shape is judged where it is read (`oauth.ts`): with no origin to compare to, a readable override is not blamed.
  const originMatchesBaseUrl = baseOrigin === null ? overrideOrigin !== null : overrideOrigin !== null && overrideOrigin === baseOrigin;
  return [{ provider: 'github', overrideOrigin, baseOrigin, originMatchesBaseUrl }];
}

/** For a signed-in caller: the provider and a boolean, never a URL or an origin. */
export function providerCallbackChecks(): Array<{ provider: string; originMatchesBaseUrl: boolean }> {
  return inspectProviderCallbacks().map(({ provider, originMatchesBaseUrl }) => ({ provider, originMatchesBaseUrl }));
}

/** At boot: one warning line per provider whose override is on another origin (or unreadable). Never throws, never refuses. */
export function warnProviderCallbackOrigins(): void {
  for (const c of inspectProviderCallbacks()) {
    if (c.originMatchesBaseUrl) continue;
    console.warn(
      `auth.provider_callback_origin_mismatch provider=${c.provider} override_origin=${c.overrideOrigin ?? 'unreadable'} ` +
        `base_origin=${c.baseOrigin ?? 'unreadable'}: the sign-in is sent to the override's origin, not to this server's, and a browser-bound sign-in cannot finish there; ` +
        'if that is not deliberate, unset the override or move it to BASE_URL\'s origin, and change the provider\'s registered redirect URI with it (docs/engineering/environment-variables.md)',
    );
  }
}
