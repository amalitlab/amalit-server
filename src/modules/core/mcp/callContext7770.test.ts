/**
 * #7770: what the MCP call contexts (`callContext.ts`) hand a resolver, pinned by their values.
 *
 * The security review of #7741 found two mutants that broke no test: the base context `callerCtx` (behind `mcpScopeCtx`) without its `...mcpContextSessionFields` line and
 * `mcpRecoveryCtx` without its `impersonation` line. Both are equivalent mutants: each field is set twice, by that line and by
 * `...mcpDelegatedPrincipal(auth)`, which every builder spreads last and which copies the projected principal (`sessionId`,
 * `impersonation`). Dropping one source changes no value, so no test can fail on it. The pins below are on the values a resolver
 * receives, and the refusal of an impersonating caller over MCP is pinned beside the platform MCP tests (`platform/mcp/server.recoveryImpersonation7770.test.ts`); they go red when BOTH sources of a field go.
 */
import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { mcpRecoveryCtx, mcpScopeCtx } from './callContext.js';

const impersonation = { sessionId: 'imp-session', actorUserId: 'admin-user', orgId: 'imp-org', expiresAt: new Date('2099-01-01') };

describe('the scope context carries the session binding (#7770, #206)', () => {
  it('a user keeps the session the connection was bound to', () => {
    expect(mcpScopeCtx({ workerCredential: null, userId: 'u1', roles: [], sessionId: 'bound-session' }).sessionId).toBe('bound-session');
  });
  it('a user bound to nothing has no session', () => {
    expect(mcpScopeCtx({ workerCredential: null, userId: 'u1', roles: [] }).sessionId).toBeUndefined();
  });
  it('a pure App key is handed the session the request names, over the one initialize bound', () => {
    const ctx = mcpScopeCtx({ workerCredential: null, appId: 'app1', roles: [], sessionId: 'init-session', requestSession: { sessionId: 'request-session', refused: false } });
    expect(ctx.sessionId).toBe('request-session');
  });
  it('a pure App key whose request names no session keeps the one initialize bound', () => {
    expect(mcpScopeCtx({ workerCredential: null, appId: 'app1', roles: [], sessionId: 'init-session' }).sessionId).toBe('init-session');
  });
  it('a pure App key whose binding was refused is handed the refusal, never an unbound call', () => {
    const ctx = mcpScopeCtx({ workerCredential: null, appId: 'app1', roles: [], sessionBindingRefused: true });
    expect({ sessionId: ctx.sessionId, sessionBindingRefused: ctx.sessionBindingRefused }).toEqual({ sessionId: undefined, sessionBindingRefused: true });
  });
});

describe('the recovery context carries the impersonation (#7770, #2175)', () => {
  it('carries an impersonation, the App key, and the scope context\'s own fields', () => {
    const auth: AuthContext = { workerCredential: null, userId: 'u1', roles: [], impersonation, appKeyId: 'key1', sessionId: 'bound-session' };
    const ctx = mcpRecoveryCtx(auth);
    // The fields alone: a failing comparison of the whole context would print its database client.
    expect({ userId: ctx.userId, impersonation: ctx.impersonation, appKeyId: ctx.appKeyId, sessionId: ctx.sessionId }).toEqual({ userId: 'u1', impersonation, appKeyId: 'key1', sessionId: 'bound-session' });
  });
  it('carries none for a caller who is not impersonated', () => {
    expect(mcpRecoveryCtx({ workerCredential: null, userId: 'u1', roles: [] }).impersonation).toBeUndefined();
  });
});
