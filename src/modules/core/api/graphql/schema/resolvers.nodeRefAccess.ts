import type { Context, ContextBase } from './resolvers.helpers.js';
import { isMemoryReadableCached, nodeBranchScopes } from './resolvers.helpers.js';
import { NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveNodeRef, isConcealedNodeRefAmbiguity, type ContextMemoryFacts } from '../../../lib/entityRef/nodeRef.js';
import { branchAdmitsLoc } from '../../../lib/auth/locPrefix.js';

/**
 * Apply the node-content gate before exposing an ambiguous historical URN.
 * A caller who can read no current claimant gets the same not-found as a
 * nonexistent ref; if any claimant is readable, the globally ambiguous ref
 * is refused without selecting a claimant by visibility (cor:urn:030:01/:02).
 *
 * #6509 (cor:api:040:03): a claimant counts as read when the single node read admits THAT node: its memory read whole, or a
 * `branch` grant (#5412) that contains the node's loc. A branch elsewhere in the memory does not count.
 */
export async function resolveNodeRefForCaller(
  ctx: ContextBase,
  ref: string,
  contextMemoryId?: string,
  options?: { includeDeleted?: boolean; contextFacts?: ContextMemoryFacts },
): Promise<{ id: string }> {
  try {
    return await resolveNodeRef(ctx.db, ref, contextMemoryId, options);
  } catch (error) {
    if (await isConcealedNodeRefAmbiguity(ctx.db, error,
      async (memoryId, loc) => await isMemoryReadableCached(ctx, memoryId)
        || branchAdmitsLoc((await nodeBranchScopes(ctx)).get(memoryId), loc))) {
      throw new NodeNotFoundError(ref);
    }
    throw error;
  }
}
