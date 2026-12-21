import type { AuthContext } from '../middleware/auth.js';
import { projectAuthContext } from '../lib/auth/principalProjection.js';

/**
 * Build the principal for delegated GraphQL doors from the server-owned fields
 * copied by projectAuthContext. The portal-only human marker is omitted. The
 * request-session projection supplies the effective binding and refusal for
 * this request; it normalizes context and does not publish an actor.
 */
export function mcpDelegatedPrincipal(auth: AuthContext): AuthContext {
  const { portalHumanUserId: _portalHumanUserId, ...principal } = projectAuthContext(auth);
  return { ...principal, ...mcpRequestSessionContext(auth) };
}

/**
 * #2123: session-sensitive MCP consumers use the current request for either
 * principal shape, with user initialization refusal as a fail-closed floor.
 * Retained worker attribution stays with the existing connection actor gate;
 * this projection neither publishes an actor nor changes credential scope.
 */
export function mcpRequestSessionContext(auth: AuthContext): Pick<AuthContext, 'sessionId' | 'sessionBindingRefused'> {
  return {
    // User transports retain their initialization binding as an attribution
    // floor. A later header cannot turn that worker into its human manager.
    // App-key N5 is request-local as before (#1749); it never grants person rights.
    sessionId: auth.userId
      ? auth.sessionId ?? auth.requestSession?.sessionId
      : auth.requestSession ? auth.requestSession.sessionId : auth.sessionId,
    sessionBindingRefused: auth.userId
      ? auth.sessionBindingRefused === true || auth.requestSession?.refused === true
      : auth.requestSession ? auth.requestSession.refused : auth.sessionBindingRefused === true,
  };
}

/**
 * hadron-internal#122: the session binding an MCP memory gate judges a call by. It reads {@link mcpRequestSessionContext}
 * (so a session named on a later request counts exactly as one named on `initialize`), and for a principal with no user
 * it keeps the connection's own binding as a floor: a request that names no session leaves the call bound to the session,
 * or refused on the binding, that `initialize` gave it. A request that names a session decides for itself, bound or
 * refused. A floor can only narrow: no reading here unbinds a call that `initialize` bound.
 */
export function mcpGateSessionBinding(auth: AuthContext): Pick<AuthContext, 'sessionId' | 'sessionBindingRefused'> {
  const request = mcpRequestSessionContext(auth);
  if (auth.userId || request.sessionId || request.sessionBindingRefused === true) return request;
  return { sessionId: auth.sessionId, sessionBindingRefused: auth.sessionBindingRefused === true };
}

/** hadron-internal#122: a pure App key (an App, no user, no impersonation) whose binding for this call was refused. */
export function mcpAppKeyBindingRefused(auth: AuthContext): boolean {
  return Boolean(auth.appId) && !auth.userId && !auth.impersonation && mcpGateSessionBinding(auth).sessionBindingRefused === true;
}

/**
 * hadron-internal#122: the session fields of a GraphQL context an MCP tool builds by hand. A pure App key gets the gate's
 * binding ({@link mcpGateSessionBinding}): the session it is bound to for this call, or the refusal, so the resolver it
 * delegates to confines it as the MCP gates do. A caller with a user keeps the connection's stored session as before
 * (hadron-internal#123 owns that shape).
 */
export function mcpContextSessionFields(auth: AuthContext): { sessionId: string | undefined; sessionBindingRefused?: true } {
  if (auth.userId || !auth.appId) return { sessionId: auth.sessionId ?? undefined };
  const binding = mcpGateSessionBinding(auth);
  return { sessionId: binding.sessionId ?? undefined, ...(binding.sessionBindingRefused === true ? { sessionBindingRefused: true as const } : {}) };
}
