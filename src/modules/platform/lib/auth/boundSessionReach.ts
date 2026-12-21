/**
 * #6153 S5: the bodies of `boundSessionReach` (`core/needs.ts`, "Who may read or write a memory"), what an App key bound
 * to a session (an App and a session, no user) reaches and writes. Moved here unchanged from `core`'s MCP gate
 * (`getMemoryAccess`'s first branch and `canWriteToMemory`'s session branch): the same queries, in the same order, on the
 * client the gate hands over. `core` keeps the shape test that selects the caller (`appId && sessionId && !userId`) and,
 * for a write, its own pre-check on the loaded row (a Worker's memory, or a row with no `user_memory_of_agent_id`, is
 * refused before this is asked).
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { sessionScopedMemoryIds } from './sessionScopedMemoryIds.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

/**
 * Memory id → `READ_ONLY` or `READ_WRITE`: the session's verified reach. Point reads separately admit named PUBLIC
 * knowledge (0114 B), without putting it in discovery. The ordinary App fold may include sibling AgentMemoryItems, so it
 * cannot answer this shape.
 */
export async function boundSessionAccess(
  db: DbClient, appId: string, sessionId: string, auth: AuthContext,
): Promise<Map<string, string>> {
  const ids = await sessionScopedMemoryIds(db, appId, sessionId, auth);
  const session = await db.session.findUnique({
    where: { id: sessionId }, select: { appId: true, memoryId: true },
  });
  if (!session || session.appId !== appId || ids.length === 0) return new Map();
  const rows = await db.memory.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { id: true, class: true, userMemoryOfAgentId: true, workerOf: { select: { id: true } } },
  });
  const scoped = new Map<string, string>();
  for (const row of rows) {
    // A session row misbound to the team's or a Worker's app-class memory
    // passes the read-scope provenance check; it is not session memory.
    if (row.class === 'app' &&
      (row.id !== session.memoryId || row.userMemoryOfAgentId === null || row.workerOf.length > 0)) continue;
    scoped.set(row.id, row.class === 'app' ? 'READ_WRITE' : 'READ_ONLY');
  }
  return scoped;
}

/**
 * A session-bound App key may write only its own bound memory. The scope helper rechecks the live App, install and memory
 * provenance; its other admissible row (the agent's system memory) is deliberately not writable.
 */
export async function boundSessionWrites(
  db: DbClient, appId: string, sessionId: string, auth: AuthContext, memoryId: string,
): Promise<boolean> {
  const session = await db.session.findUnique({
    where: { id: sessionId },
    select: { appId: true, memoryId: true },
  });
  return session?.appId === appId && session.memoryId === memoryId &&
    (await sessionScopedMemoryIds(db, appId, sessionId, auth)).includes(memoryId);
}
