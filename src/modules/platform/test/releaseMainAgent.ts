/**
 * #9011 (QAHN; QAIP = a): an App's main Agent is never uninstalled, also when it is the App's only Agent. A test whose subject is
 * what an uninstall does (its grants, memories, register rows or locks), not the main Agent, calls this first: it leaves the App
 * with no main Agent when the main Agent is the one about to be uninstalled, and changes nothing otherwise. The state is one the
 * product reaches too: a hard delete of a former main Agent (its owner's account erased) leaves `main_agent_id` NULL with other
 * Agents still installed. The refusal itself is pinned in `src/composition/test/mainAgentUninstall9011.test.ts`.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';

export async function releaseMainAgent(db: Pick<PrismaClient, '$executeRaw'>, appId: string, agentId: string): Promise<void> {
  await db.$executeRaw`UPDATE apps SET main_agent_id = NULL WHERE id = ${appId} AND main_agent_id = ${agentId}`;
}
