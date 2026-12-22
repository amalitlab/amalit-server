/**
 * Two App locks of the task write transaction (`api/graphql/schema/taskWriteTx.ts`), in `platform` because each is one
 * advisory-lock statement keyed by the App id and reads no table (hadron-server#7497, tie A of slice 17). The names,
 * the keys and the modes are what they were in `proj` (`lockTaskGraph`) and `team` (`lockWakeBudget`), which re-export
 * them from where they were, so no caller changes. The order the locks are taken in is kept by `taskWriteTx.ts`
 * (the awaits of its `afterLock`; the stop fence's place is explained in `team`'s stop-signal state): stop fence, task graph, reportsTo
 * graph, worker locks, member row, wake budget, worker row.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';

/** #2644: after stop-fence, before reportsTo/worker/task rows, on every task decision. */
export async function lockTaskGraph(tx: Prisma.TransactionClient, appId: string, mode: 'shared' | 'exclusive' = 'exclusive'): Promise<void> {
  if (mode === 'shared') await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${'task-blockers:' + appId}, 0))`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'task-blockers:' + appId}, 0))`;
}

/**
 * The App's wake-budget lock: wake issuance takes it and THEN the worker rows, so any writer that needs both (a worker
 * ending its own subscription, #5899) takes it first, before the worker row, or the two can wait on each other.
 */
export async function lockWakeBudget(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, appId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'wakebudget:' + appId}, 0))`;
}
