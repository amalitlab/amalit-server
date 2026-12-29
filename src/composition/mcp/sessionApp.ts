/**
 * amalit-server#9074 (QGV = A, Holger 2026-12-14; cor:aut:020:02): the App a user's MCP call is confined to by its session.
 *
 * A user's call inside a session that belongs to ONE App reaches only that App's personal and private memories of the person's
 * own (the memory gates read it to refuse the rest; see `modules/core/lib/auth/sessionAppRefusal.ts`). This module finds it. It is MCP
 * only: the MCP server binds it per tool call, and a GraphQL request never does, so a GraphQL call with a session header reads as
 * it always has (cor:acl:010:04).
 *
 * Which session, strongest first: a session the call NAMES in its own `session` argument and the request layer accepted (it
 * decides for this call, ahead of the connection's); else the one this request is in (`mcpRequestSessionContext`: named on the
 * request or stored on the connection); else the one session the connection started and still holds (`credited`, the caller's to
 * supply; a connection holding several is not credited and the call stays as it was). Its App is `Session.appId` read from the
 * row whatever the row's state, so a session that ended or went dormant after it was bound stays confined to its App; a row that
 * is not the caller's, or has no App (a coding session), confines nothing. A refused binding names no session.
 */
import type { DbClient } from '../../shared/integrations/db/dbClient.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { mcpRequestSessionContext } from '../../modules/auth/mcp/requestSession.js';
import { isRunPrincipal } from '../../modules/auth/lib/auth/runPrincipal.js';
import { bindCallSessionApp } from '../../shared/lib/callSessionApp.js';

/** The App this call's session belongs to, or undefined (no session, a session of no App, or a caller it does not confine). */
export async function sessionAppIdOf(
  db: DbClient,
  auth: AuthContext,
  sessions: { named?: string | null; credited?: string | null } = {},
): Promise<string | undefined> {
  if (!auth.userId || auth.appKeyId || auth.impersonation || isRunPrincipal(auth)) return undefined;
  let sessionId: string | undefined = sessions.named ?? undefined;
  if (!sessionId) {
    const binding = mcpRequestSessionContext(auth);
    if (binding.sessionBindingRefused === true) return undefined;
    sessionId = binding.sessionId ?? sessions.credited ?? undefined;
  }
  if (!sessionId) return undefined;
  const row = await db.session.findUnique({ where: { id: sessionId }, select: { appId: true, userId: true } });
  return row && row.userId === auth.userId && row.appId ? row.appId : undefined;
}

/** Bind this tool call's session App (cleared when the call is in no session of an App). */
export async function attachSessionApp(
  db: DbClient,
  auth: AuthContext,
  sessions: { named?: string | null; credited?: string | null } = {},
): Promise<void> {
  bindCallSessionApp(await sessionAppIdOf(db, auth, sessions));
}
