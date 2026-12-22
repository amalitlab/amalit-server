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
});
