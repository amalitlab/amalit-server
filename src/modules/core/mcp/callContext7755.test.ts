/** #7755: the scope tools and the object and edge tools take the same context; a field added for one is added for both. */
import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { mcpObjectCtx, mcpScopeCtx } from './callContext.js';

describe('#7755 mcpScopeCtx and mcpObjectCtx carry the same fields', () => {
  it('for a caller with an App, a session and roles', () => {
    const auth = { userId: 'u1', appId: 'a1', clientId: 'c1', roles: ['READER'], organizationId: 'o1' } as unknown as AuthContext;
    const scope = mcpScopeCtx(auth);
    const object = mcpObjectCtx(auth);
    expect(Object.keys(object).sort()).toEqual(Object.keys(scope).sort());
    expect({ ...object, readsAuthorTask: undefined }).toEqual({ ...scope, readsAuthorTask: undefined });
    expect(scope).toMatchObject({ userId: 'u1', appId: 'a1', clientId: 'c1', roles: ['READER'], organizationId: 'o1' });
  });

  // Security S1 of the review of #8077: the identity the resolvers' gates judge a call by comes through this one base now.
  // The explicit worker-credential, key and sign-in fields are also carried by `mcpDelegatedPrincipal`, so only deleting that
  // spread changes what a caller sees; this pins the result either way.
  it('carries the caller\'s worker credential, key, sign-in and impersonation into both', () => {
    const workerCredential = Object.freeze({ id: 'wc1', sessionId: 's1', workerId: 'w1' });
    const impersonation = { orgId: 'o9', actorUserId: 'adm' } as never;
    const auth = { userId: 'u1', roles: [], workerCredential, apiKeyId: 'k1', signInId: 'si1', impersonation } as unknown as AuthContext;
    for (const ctx of [mcpScopeCtx(auth), mcpObjectCtx(auth)]) {
      expect(ctx.workerCredential).toEqual(workerCredential);
      expect(ctx.apiKeyId).toBe('k1');
      expect(ctx.signInId).toBe('si1');
      expect(ctx.impersonation).toEqual(impersonation);
    }
  });
});
