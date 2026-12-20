import type { Prisma } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';

/** What one purged Agent took with it, as the audit row records it (#5839). */
export interface AgentPurgeAuditEntry {
  agentId: string;
  agentUrn: string;
  systemMemoryId: string | null;
  systemMemoryUrn: string | null;
  removed: Array<{ kind: string; count: number }>;
  /** #6626: the pointers the apply cleared on holders that were not live (the report's `clears`, with the same once-per-memory counting). */
  cleared: Array<{ kind: string; count: number }>;
}

/**
 * Write the append-only record of an applied purge (#5839; hrn:node:hadronmemory.com:specs:cor:dmo:010:04: "each
 * removal is recorded, with who, when and what, in the same write"). Called inside the purge's own transaction,
 * after the deletes, so the record and the removal commit or roll back together. Returns the row's id.
 */
export async function writeAgentPurgeAudit(
  tx: Prisma.TransactionClient,
  input: { actorUserId: string; namedRefs: string[]; removed: AgentPurgeAuditEntry[] },
): Promise<string> {
  const id = generateId();
  await tx.agentPurgeAudit.create({
    data: {
      id,
      actorUserId: input.actorUserId,
      namedRefs: input.namedRefs,
      removed: input.removed as unknown as Prisma.InputJsonValue,
    },
  });
  return id;
}
