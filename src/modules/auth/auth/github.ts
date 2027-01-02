import { getProjectBaseUrl } from '../../../shared/lib/baseUrl.js';
import { providerUrl } from './providerEndpoints.js';
export interface GitHubUser {
  id: number;         // GitHub numeric ID
  login: string;
  name: string | null;
  avatar_url: string;
}

const GITHUB_AUTH_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_API = 'https://api.github.com';

/**
 * The GitHub authorization URL for the given state. `selectAccount` (#6772, after "Switch account" on the OAuth consent
 * page) asks GitHub for its account picker (`prompt=select_account`, the one value GitHub documents); without it GitHub
 * completes the step by itself for an app the user already authorized, as the same account.
 */
export function buildAuthUrl(state: string, opts: { selectAccount?: boolean } = {}): string {
  const params = new URLSearchParams({
    client_id: process.env.GITHUB_OAUTH_APP_CLIENT_ID!,
    redirect_uri: process.env.GITHUB_OAUTH_APP_AUTH_CALLBACK_URL ?? getCallbackUrl(),
    scope: 'read:user',
    state,
  });
  if (opts.selectAccount) params.set('prompt', 'select_account');
  return `${providerUrl('github', GITHUB_AUTH_URL)}?${params}`;
}

export async function exchangeCode(code: string): Promise<string> {
  const res = await fetch(providerUrl('github', GITHUB_TOKEN_URL), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: process.env.GITHUB_OAUTH_APP_CLIENT_ID,
      client_secret: process.env.GITHUB_OAUTH_APP_CLIENT_SECRET,
      code,
    }),
  });
  const data = (await res.json()) as { access_token?: string; error?: string };
  if (data.error || !data.access_token) {
    throw new Error(`GitHub OAuth error: ${data.error ?? 'no access_token'}`);
  }
  return data.access_token;
}

export async function fetchUser(accessToken: string): Promise<GitHubUser> {
  const res = await fetch(`${providerUrl('github', GITHUB_API)}/user`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`GitHub API error: ${res.status}`);
  return res.json() as Promise<GitHubUser>;
}

export async function checkOrgMembership(
  accessToken: string,
  org: string,
): Promise<boolean> {
  const res = await fetch(`${providerUrl('github', GITHUB_API)}/user/orgs`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return false;
  const orgs = (await res.json()) as Array<{ login: string }>;
  return orgs.some((o) => o.login.toLowerCase() === org.toLowerCase());
}

function getCallbackUrl(): string {
  const base = getProjectBaseUrl();
  return `${base}/auth/github/callback`;
}
