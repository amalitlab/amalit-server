import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';

/**
 * Why a deleted Agent's row was not removed: a retained install memory names it (a deleted one too: it still needs
 * this identity to enforce its org-text audience), or a Worker casting still references it (`workers.agent_id` is
 * Restrict: the casting's history keeps it reserved, cor:agt:020:02).
 */
export type AgentTombstoneKept = 'install_memory' | 'worker_casting';

/** The Worker casting's Restrict key, the only foreign-key refusal this function answers as a kept tombstone. */
const WORKER_CASTING_FKEY = 'workers_agent_id_fkey';

/**
 * Hard-delete a deleted Agent's row, unless one of the two protections above keeps it. The one implementation of
 * those protections, shared by `createAgent`'s supplied-slug reclaim (#974, #5203) and the platform-admin purge
 * (#5839, hrn:node:hadronmemory.com:specs:cor:dmo:010:04: "nothing that already protects a deleted Agent is
 * bypassed"), so a change to either reaches both.
 *
 * The caller has judged that the row is a tombstone. The install-memory protection is the delete's own predicate;
 * the casting is the foreign key's refusal (P2003 on {@link WORKER_CASTING_FKEY}). Inside a transaction a P2003 aborts
 * it, so a caller in one must refuse (and roll back) on `worker_casting`. Any other refusal (another Restrict key,
 * such as a base or an import) is not a casting and is rethrown. `absent` says the row is already gone, which is not a
 * protection.
 */
export async function deleteAgentTombstone(
  db: Pick<PrismaClient, 'agent'> | Prisma.TransactionClient,
  agentId: string,
): Promise<'deleted' | 'absent' | AgentTombstoneKept> {
  try {
    const { count } = await db.agent.deleteMany({ where: { id: agentId, installMemories: { none: {} } } });
    if (count > 0) return 'deleted';
    return await db.agent.count({ where: { id: agentId } }) === 0 ? 'absent' : 'install_memory';
  } catch (e: unknown) {
    // Prisma 6.19's P2003 meta carries `constraint`; `field_name` is the older shape (as resolvers.mutation.session.ts reads it).
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003'
      && String(e.meta?.constraint ?? e.meta?.field_name ?? '').includes(WORKER_CASTING_FKEY)) return 'worker_casting';
    throw e;
  }
}
