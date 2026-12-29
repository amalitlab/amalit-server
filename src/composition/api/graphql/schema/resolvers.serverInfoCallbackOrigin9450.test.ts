/**
 * #9450: `Query.serverInfo.providerCallbacks` says, for a signed-in caller only, whether a provider's sign-in callback override
 * is on BASE_URL's origin: the provider name and a boolean, never the URL. An anonymous read carries no trace of it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSchema } from 'graphql';
import { resolvers } from './resolvers.js';
import { typeDefs } from './typeDefs.js';
import type { Context } from './resolvers.js';

const serverInfo = resolvers.Query.serverInfo as (p: unknown, a: unknown, c: Context) => Promise<Record<string, unknown>>;
const OVERRIDE = 'GITHUB_OAUTH_APP_AUTH_CALLBACK_URL';
afterEach(() => vi.unstubAllEnvs());

describe('#9450 serverInfo.providerCallbacks', () => {
  it('a signed-in person or a key reads the provider and a boolean for an override on another origin', async () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    vi.stubEnv(OVERRIDE, 'https://old.example.com/auth/github/callback');
    for (const ctx of [{ userId: 'u1' }, { appId: 'a1' }] as Context[]) {
      const info = await serverInfo({}, {}, ctx);
      expect(info.providerCallbacks).toEqual([{ provider: 'github', originMatchesBaseUrl: false }]);
      expect(JSON.stringify(info)).not.toContain('old.example.com');
    }
  });

  it('a same-origin override reads true; no override reads an empty list', async () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    vi.stubEnv(OVERRIDE, 'https://new.example.com/auth/github/callback');
    expect((await serverInfo({}, {}, { userId: 'u1' } as Context)).providerCallbacks).toEqual([{ provider: 'github', originMatchesBaseUrl: true }]);
    delete process.env[OVERRIDE];
    expect((await serverInfo({}, {}, { userId: 'u1' } as Context)).providerCallbacks).toEqual([]);
  });

  it('an anonymous read carries no trace of it: null, and no origin or check in the answer', async () => {
    vi.stubEnv('BASE_URL', 'https://new.example.com');
    vi.stubEnv(OVERRIDE, 'https://old.example.com/auth/github/callback');
    const info = await serverInfo({}, {}, {} as Context);
    expect(info.providerCallbacks).toBeNull();
    // signInPages names GitHub on any server, so the trace to look for is the override's origin and the new field, not the provider.
    expect(JSON.stringify(info)).not.toMatch(/old\.example\.com|originMatches|providerCallback/);
  });

  it('the field is additive and described in the SDL', () => {
    const t = buildSchema(typeDefs).getType('ServerInfo') as import('graphql').GraphQLObjectType;
    const f = t.getFields().providerCallbacks!;
    expect(f.type.toString()).toBe('[ProviderCallbackCheck!]');
    expect(f.description).toMatch(/signed-in/i);
    expect(f.description).toMatch(/never the URL/i);
  });
});
