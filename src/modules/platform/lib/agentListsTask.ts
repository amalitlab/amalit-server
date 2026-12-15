/**
 * #6360 — `core`'s `agentListsTask` (`core/needs.ts`): whether an Agent's task list (cor:dmo:050:15) holds a node,
 * under the list's own gate, so a task check never admits more than the list would name.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { AgentNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { listAgentTasks } from './agentDefinitionLists.js';

export async function agentListsTask(tx: Prisma.TransactionClient, auth: AuthContext, agentId: string, nodeId: string): Promise<boolean> {
  try {
    return (await listAgentTasks(tx as PrismaClient, auth, agentId, agentId)).some((task) => task.node.id === nodeId);
  } catch (error) {
    // The gate's refusal: this caller may not list the Agent's tasks, so none is theirs to name.
    if (error instanceof AgentNotFoundError) return false;
    throw error;
  }
}
