/**
 * #7198 (Local F1 of #7192) — every surface that depends on "this sign-in provider is configured" reads the ONE check,
 * `isSignInProviderConfigured` (`signInProviders.ts`, #7190), in a single place. The surfaces are the `/auth/<provider>`
 * start routes (`providerSignInRoutes.ts`), the fresh-sign-in legs (`freshSignInRoutes.ts`), the OAuth prompt and default provider
 * (`oauth.ts`) and `GET /capabilities` (`capabilities.ts`, via `signInCapabilities`). A surface that went back to its
 * own env test would drift from the rest; this pin fails then. Behaviour per surface is held by its own test file.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const SURFACES: Array<{ name: string; file: string; calls: RegExp[] }> = [
  {
    name: '/auth/<provider> start routes',
    file: '../../modules/auth/api/providerSignInRoutes.ts',
    calls: ['google', 'apple', 'github'].map((p) => new RegExp(`isSignInProviderConfigured\\('${p}'\\)`)),
  },
  {
    name: 'fresh-sign-in legs',
    file: '../../modules/auth/api/freshSignInRoutes.ts',
    calls: ['google', 'apple', 'github'].map((p) => new RegExp(`isSignInProviderConfigured\\('${p}'\\)`)),
  },
  { name: 'OAuth sign-in prompt', file: '../../modules/auth/auth/oauth.ts', calls: [/isSignInProviderConfigured\(id\)/] },
  { name: 'GET /capabilities', file: './capabilities.ts', calls: [/signInCapabilities\(\)/] },
];

// What a surface must not use instead: a provider's own env or its own configured-check.
const OWN_CHECKS = [
  /\bisGoogleConfigured\b/,
  /\bisAppleConfigured\b/,
  /\bisGitHubConfigured\b/,
  /process\.env\.(GOOGLE_CLIENT_(ID|SECRET)|APPLE_(CLIENT_ID|TEAM_ID|KEY_ID|PRIVATE_KEY)|GITHUB_OAUTH_APP_CLIENT_(ID|SECRET))/,
];

describe('#7198 every sign-in surface reads the one configured check', () => {
  it.each(SURFACES)('$name asks isSignInProviderConfigured (signInCapabilities) and keeps no check of its own', ({ file, calls }) => {
    const src = code(read(file));
    for (const call of calls) expect(src, String(call)).toMatch(call);
    for (const own of OWN_CHECKS) expect(src, String(own)).not.toMatch(own);
  });
});
