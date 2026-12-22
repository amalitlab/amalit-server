/**
 * hadron-internal#157 (hrn:node:hadronmemory.com:specs:cor:acl:010:01; Holger, QUT = A): copying or merging a memory's
 * content into another memory needs a read of the source that the caller holds in their own right: as its owner, a member,
 * a share grantee, a participant of its App, or anyone, when it is PUBLIC. The platform ADMIN/OWNER role is not such a read.
 *
 * One rule for every door that carries content from one memory into another. It only ever narrows a caller who holds the
 * platform role, and each door asks it beside its own gates, never instead of them. `transferMemoryOwnership`, which moves a
 * whole memory between owners, is a different act with its own rule (#7046).
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { withoutRequestCaches } from '../../../auth/lib/auth/authRequest.js';
import { isPlatformAdmin, withoutPlatformRole } from '../../../auth/lib/auth/platformRole.js';
import { forbiddenError } from '../../../../shared/lib/refusals.js';
import { canReadMemory } from '../../mcp/access-control.js';

export const OWN_READ_REFUSAL =
  'Forbidden: taking content out of a memory needs a read of it in your own right; the platform role does not give one.';

/**
 * Does this caller read the memory without the platform role? True, with no query, for a caller who does not hold the role:
 * the door's own gates have judged them. Inside a transaction pass its client: no memoized answer is reused, so the answer
 * is the database's as it is now.
 */
export async function readsInOwnRight(
  client: PrismaClient | Prisma.TransactionClient,
  caller: AuthContext,
  memoryId: string,
): Promise<boolean> {
  if (!isPlatformAdmin(caller)) return true;
  const db = client as PrismaClient;
  const memory = await db.memory.findUnique({ where: { id: memoryId }, select: { class: true } });
  // The platform role reaches no personal or private memory, so whoever passed the door's gates did so on their own claim.
  if (memory?.class === 'personal' || memory?.class === 'private') return true;
  return canReadMemory(db, withoutRequestCaches(withoutPlatformRole({ ...caller, db })), memoryId);
}

/** {@link readsInOwnRight} as a gate. */
export async function requireOwnRead(
  client: PrismaClient | Prisma.TransactionClient,
  caller: AuthContext,
  memoryId: string,
): Promise<void> {
  if (!(await readsInOwnRight(client, caller, memoryId))) throw forbiddenError(OWN_READ_REFUSAL);
}
