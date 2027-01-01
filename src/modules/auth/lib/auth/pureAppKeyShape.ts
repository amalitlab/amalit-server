/**
 * The pure App key's shape (#6153: moved down from `platform/lib/appMemoryLinks.ts`). It reads only `auth`'s request fields
 * (`appId`, `userId`, `sessionId`, `sessionBindingRefused`, `impersonation`), so the question is `auth`'s, and `core` asks it
 * without importing `platform`.
 */

/** The principal shape a grant read applies to: an App key or a userless run, nothing else. */
export function isPureAppKeyShape(auth: {
  appId?: string | null; userId?: string | null; sessionId?: string | null; impersonation?: unknown; sessionBindingRefused?: boolean;
}): boolean {
  return Boolean(auth.appId) && !auth.userId && !auth.sessionId && !auth.sessionBindingRefused && !auth.impersonation;
}

/**
 * hadron-internal#122 (cor:aut:020:02): a pure App key (an App, no user, no impersonation) whose session binding was
 * refused. It is bound to no session and reaches nothing. The one definition every layer asks (the MCP wrapper, the MCP
 * memory gates, the GraphQL read arms), so they cannot drift.
 */
export function isRefusedPureAppKeyBinding(auth: {
  appId?: string | null; userId?: string | null; impersonation?: unknown; sessionBindingRefused?: boolean;
}): boolean {
  return Boolean(auth.appId) && !auth.userId && !auth.impersonation && auth.sessionBindingRefused === true;
}
