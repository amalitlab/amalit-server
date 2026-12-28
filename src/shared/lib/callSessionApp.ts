/**
 * amalit-server#9074: the App of the session an MCP tool call is in, held for that call only. See
 * `modules/core/lib/auth/sessionAppRefusal.ts` for the rule that reads it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface SessionAppCaller { sessionAppId?: string; userId?: string | null }

/**
 * The session App of THIS tool call. Held per call, never on the connection's shared `auth`: the calls of one JSON-RPC batch run
 * at the same time and may name different sessions, so a field on `auth` would let one call change another's. Set only by the MCP
 * tool-call code ({@link bindCallSessionApp}); a GraphQL request never runs inside it, so it reads none.
 */
export const callSessionAppStorage = new AsyncLocalStorage<{ sessionAppId?: string }>();

/** Open this tool call's own holder (one per call, so sibling calls never share it). Opened once, at the MCP dispatch boundary. */
export function withCallSessionApp<T>(fn: () => T): T {
  return callSessionAppStorage.run({}, fn);
}

/** Record this tool call's session App in its own holder (a no-op outside a call, so no other path can set it). */
export function bindCallSessionApp(sessionAppId: string | undefined): void {
  const holder = callSessionAppStorage.getStore();
  if (holder) holder.sessionAppId = sessionAppId;
}

/** The session App this caller is confined to: the call's own, else a context's copy of it (`projectAuthContext`). */
export function callerSessionAppId(caller: Pick<SessionAppCaller, 'sessionAppId'>): string | undefined {
  const own = callSessionAppStorage.getStore();
  return own ? own.sessionAppId : caller.sessionAppId;
}

