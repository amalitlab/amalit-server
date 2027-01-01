/**
 * Tenant-scoped flow-node resolution — shared by the production run deps
 * (assemble/selectNext/writeOutput) and the run tools (plan-tools phase 3).
 * Lives here rather than in appRunDeps so tools ← registry ← deps stays
 * acyclic.
 *
 * Two guards every flow touch inherits (PR-493 / PR-532 review lineage):
 *  - a URN resolves only inside the run's own tenant (#5077: its App's owner, an organization or a person) — cross-tenant
 *    reads are not a run capability in v1 regardless of URN knowledge;
 *  - encrypted memories are denied on EVERY hop/touch, not just the entry
 *    (spec 041 D-2026-07-06-B — the run has no session key).
 */

import { canReadMemory } from '../../../core/mcp/access-control.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { type OwnerRef, isOwnedBy } from '../../../auth/lib/owner.js';
import { memoryAtStoredAddress } from '../../../core/lib/entityRef/storedMemoryAddress.js';
import { splitNodeUrn } from '../../../../shared/lib/urn.js';

async function findFlowMemory(db: DbClient, memoryUrn: string, tenant: OwnerRef) {
  // #9897: an address kept from before a rename still names its memory (the live address first, then the alias map); an alias gives no access, so
  // the tenant's own-memory test runs on the memory the address leads to, and another owner's memory is not found, as for a live address.
  const memory = await memoryAtStoredAddress(db, memoryUrn);
  if (!memory || !isOwnedBy(memory, tenant)) return null;
  return { id: memory.id, urn: memory.urn, isEncrypted: memory.isEncrypted };
}

/** Why a flow node cannot be loaded, in the order the lookup checks. */
type FlowNodeRefusal = 'memory-missing' | 'encrypted' | 'unreadable' | 'node-missing';

type FlowMemory = NonNullable<Awaited<ReturnType<typeof findFlowMemory>>>;
type FlowNodeFound = {
  refusal?: undefined;
  memory: FlowMemory;
  loc: string;
  node: { id: string; name: string | null; data: unknown; content: string | null; deletedAt: Date | null };
};

function refusalMessage(refusal: FlowNodeRefusal, urn: string): string {
  switch (refusal) {
    case 'memory-missing': return `Flow memory not found for "${urn}".`;
    case 'encrypted': return `Headless runs are unavailable on encrypted memories — flow routed into "${urn}".`;
    case 'unreadable': return `Flow memory not readable under the run principal.`;
    case 'node-missing': return `Flow node not found: "${urn}".`;
  }
}

export async function resolveFlowMemory(
  db: PrismaClient,
  memoryUrn: string,
  /** #5077: the run's tenant, an organization or a person. The filter states BOTH owner columns (never `IS NULL` alone). */
  tenant: OwnerRef,
  forUrn: string,
) {
  const memory = await findFlowMemory(db, memoryUrn, tenant);
  if (!memory) throw new Error(refusalMessage('memory-missing', forUrn));
  if (memory.isEncrypted) throw new Error(refusalMessage('encrypted', forUrn));
  return memory;
}

/**
 * The one lookup behind {@link loadFlowNode} and {@link canLoadFlowNode}: the run's tenant owns the memory, it is not encrypted, the
 * principal can read it, and the node is there and not soft-deleted, checked in that order. A database fault propagates.
 */
async function lookupFlowNode(db: DbClient, nodeUrn: string, tenant: OwnerRef, principal: AuthContext, withContent: boolean): Promise<{ refusal: FlowNodeRefusal } | FlowNodeFound> {
  const { memoryUrn, loc } = splitNodeUrn(nodeUrn);
  const memory = await findFlowMemory(db, memoryUrn, tenant);
  if (!memory) return { refusal: 'memory-missing' };
  if (memory.isEncrypted) return { refusal: 'encrypted' };
  if (!(await canReadMemory(db, principal, memory.id))) return { refusal: 'unreadable' };
  const node = await db.node.findUnique({
    where: { loc_memoryId: { loc, memoryId: memory.id } },
    // The yes-or-no form reads the flags it judges on, not the node's content.
    select: withContent ? { id: true, name: true, data: true, content: true, deletedAt: true } : { id: true, deletedAt: true },
  });
  if (!node || node.deletedAt) return { refusal: 'node-missing' };
  // `withContent` is true for every caller that reads the node's fields (loadFlowNode); the boolean form never does.
  return { memory, loc, node: node as FlowNodeFound['node'] };
}

export async function loadFlowNode(db: PrismaClient, nodeUrn: string, tenant: OwnerRef, principal: AuthContext) {
  const found = await lookupFlowNode(db, nodeUrn, tenant, principal, true);
  if (found.refusal !== undefined) throw new Error(refusalMessage(found.refusal, nodeUrn));
  return found;
}

/** Would {@link loadFlowNode} load this node? The same lookup, answered as yes or no; a database fault propagates. */
export async function canLoadFlowNode(db: DbClient, nodeUrn: string, tenant: OwnerRef, principal: AuthContext): Promise<boolean> {
  return (await lookupFlowNode(db, nodeUrn, tenant, principal, false)).refusal === undefined;
}
