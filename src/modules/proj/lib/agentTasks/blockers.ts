import type { Prisma } from '../../../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';

// #7497: the two App locks of a task write live in platform; this path keeps its name.
export { lockTaskGraph } from '../../../platform/lib/agentTasks/appLocks.js';
import { lockTaskGraph } from '../../../platform/lib/agentTasks/appLocks.js';
/** The single range rule used by creates, dedicated mutations and future edit calls. */
export function taskPriority(value: number | null | undefined): number {
  if (value == null) return 1;
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    throw new GraphQLError('priority must be an integer from 1 to 5.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  return value;
}
/** A link that would make a task wait for itself; also raised by the match preview (#6431), which links nothing. */
export const blockerCycle = (): GraphQLError => new GraphQLError('This blocker would create a cycle.', { extensions: { code: 'TASK_BLOCKER_CYCLE' } });
/** Caller holds the App graph lock and has checked assigner authority and same-App refs. */
export async function addTaskBlocker(tx: Prisma.TransactionClient, taskId: string, blockerTaskId: string): Promise<void> {
  const cyclic = await tx.$queryRaw<{ found: boolean }[]>`
    WITH RECURSIVE reach(id) AS (
      SELECT ${blockerTaskId}::text UNION
      SELECT b.blocker_task_id FROM agent_task_blockers b JOIN reach r ON b.task_id = r.id
    ) SELECT EXISTS(SELECT 1 FROM reach WHERE id = ${taskId}) AS found`;
  if (cyclic[0]?.found) throw blockerCycle();
  await tx.agentTaskBlocker.upsert({ where: { taskId_blockerTaskId: { taskId, blockerTaskId } },
    create: { taskId, blockerTaskId }, update: {} });
}
/** The single unlink path. SQL owns last-blocker release, including owner cascades. */
export async function removeTaskBlocker(tx: Prisma.TransactionClient, taskId: string, blockerTaskId: string): Promise<void> {
  await tx.agentTaskBlocker.deleteMany({ where: { taskId, blockerTaskId } });
}
