/**
 * amalit-server#9074 (QGV = A; cor:aut:020:02): the one refusal both memory gates read. Over MCP, a user's call inside a session
 * that belongs to an App is refused the person's own personal and private memory that belongs to a different App, whether or
 * not an App is selected. A memory of no App (free-standing, or a legacy row with an Agent and no App) is not refused here.
 *
 * Narrow only: it never admits anything, and `sessionAppId` is set by the MCP server's tool-call code and nothing else, so a
 * GraphQL call (with or without a session header) carries none and every function here is a no-op for it. The field is the
 * session's App as stored, read per call; it is never copied into `appId`.
 */
import { callerSessionAppId } from '../../../../shared/lib/callSessionApp.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

import type { SessionAppCaller } from '../../../../shared/lib/callSessionApp.js';

/** The caller's own personal or private memory belongs to an App other than their session's. */
export function refusedBySessionApp(caller: Pick<SessionAppCaller, 'sessionAppId'>, memory: { appId: string | null }): boolean {
  const sessionAppId = callerSessionAppId(caller);
  return !!sessionAppId && memory.appId !== null && memory.appId !== sessionAppId;
}

/** `ids` without the caller's own personal and private memories of another App than their session's. */
export async function withoutOtherAppOwnMemories(db: DbClient, caller: SessionAppCaller, ids: string[]): Promise<string[]> {
  const sessionAppId = callerSessionAppId(caller);
  if (!sessionAppId || !caller.userId || ids.length === 0) return ids;
  const refused = new Set((await db.memory.findMany({
    where: { id: { in: ids }, userId: caller.userId, class: { in: ['personal', 'private'] }, appId: { not: null, notIn: [sessionAppId] } },
    select: { id: true },
  })).map((row) => row.id));
  return refused.size ? ids.filter((id) => !refused.has(id)) : ids;
}
