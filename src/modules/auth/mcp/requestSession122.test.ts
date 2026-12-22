/**
 * hadron-internal#122 (cor:aut:020:02): the principal an MCP tool hands to the GraphQL door it delegates to carries the same
 * session binding the MCP memory gates judge by ({@link mcpGateSessionBinding}). Every tool that builds a context by hand
 * spreads {@link mcpDelegatedPrincipal} last, so its session fields are the ones the resolver reads.
 */
import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../middleware/auth.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal, mcpGateSessionBinding, mcpRequestSessionContext } from './requestSession.js';

const key = (fields: Partial<AuthContext>): AuthContext => ({ appId: 'app-1', roles: [], ...fields }) as AuthContext;
const binding = (p: AuthContext) => ({ sessionId: p.sessionId, refused: p.sessionBindingRefused === true, request: p.requestSession });

describe('hadron-internal#122: mcpDelegatedPrincipal carries the gate binding of a pure App key', () => {
  it('bound on initialize, a request that names none: still bound to that session', () => {
    const auth = key({ sessionId: 's-init', sessionBindingRefused: false, requestSession: { sessionId: undefined, refused: false } });
    expect(binding(mcpDelegatedPrincipal(auth))).toEqual({ sessionId: 's-init', refused: false, request: { sessionId: 's-init', refused: false } });
  });

  it('refused on initialize, a request that names none: still refused', () => {
    const auth = key({ sessionId: undefined, sessionBindingRefused: true, requestSession: { sessionId: undefined, refused: false } });
    expect(binding(mcpDelegatedPrincipal(auth))).toEqual({ sessionId: undefined, refused: true, request: { sessionId: undefined, refused: true } });
  });

  it('refused on initialize, a request that names a live session: bound to it, not refused (the request decides)', () => {
    const auth = key({ sessionId: undefined, sessionBindingRefused: true, requestSession: { sessionId: 's-live', refused: false } });
    expect(binding(mcpDelegatedPrincipal(auth))).toEqual({ sessionId: 's-live', refused: false, request: { sessionId: 's-live', refused: false } });
  });

  it('every case agrees with the gates: the principal is bound exactly as mcpGateSessionBinding says', () => {
    for (const auth of [
      key({ sessionId: 's-init', requestSession: { sessionId: undefined, refused: false } }),
      key({ sessionBindingRefused: true, requestSession: { sessionId: 's-live', refused: false } }),
      key({ sessionId: 's-init', requestSession: { sessionId: undefined, refused: true } }),
      key({}),
    ]) {
      const gate = mcpGateSessionBinding(auth);
      const p = mcpDelegatedPrincipal(auth);
      expect([p.sessionId, p.sessionBindingRefused === true]).toEqual([gate.sessionId ?? undefined, gate.sessionBindingRefused === true]);
      // The request projection every hand-built context and rule spreads reads the same binding (condition 1 of the gate).
      const req = mcpRequestSessionContext(auth);
      expect([req.sessionId ?? undefined, req.sessionBindingRefused === true]).toEqual([gate.sessionId ?? undefined, gate.sessionBindingRefused === true]);
    }
  });

  it('the fields of a context built without the delegated spread carry the same binding (mcpContextSessionFields)', () => {
    expect(mcpContextSessionFields(key({ sessionId: 's-init', requestSession: { sessionId: undefined, refused: false } }))).toEqual({ sessionId: 's-init' });
    expect(mcpContextSessionFields(key({ sessionId: 's-init', requestSession: { sessionId: undefined, refused: true } })))
      .toEqual({ sessionId: undefined, sessionBindingRefused: true });
    expect(mcpContextSessionFields(key({ requestSession: { sessionId: 's-live', refused: false } }))).toEqual({ sessionId: 's-live' });
  });

  it('CONTROL: a caller with a user keeps its own floor (#2123), unchanged by this', () => {
    const auth = key({ userId: 'u-1', sessionId: 's-init', requestSession: { sessionId: undefined, refused: false } });
    expect(binding(mcpDelegatedPrincipal(auth))).toEqual({ sessionId: 's-init', refused: false, request: { sessionId: undefined, refused: false } });
  });
});
