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
 *
 * #48 (cor:api:140:03, cor:acl:090:01): the same predicate judges the node a ref resolves to. A node the caller cannot read
 * answers the surface's own `NODE_NOT_FOUND`, exactly as a missing node does, whichever form (PK or URN) named it, so no caller
 * of this function can tell an unreadable node from a missing one. The thrown error never carries the sent value. The predicate
 * is the node-content gate the point read uses (`isMemoryReadableCached`, which includes a gate that admits only a NAMED memory,
 * such as an App key's PUBLIC knowledge read #3306, plus a `branch` grant containing the loc), so nothing a caller can read
 * today stops resolving. A caller that then runs a stricter gate of its own keeps it.
 */
export async function resolveNodeRefForCaller(
  ctx: ContextBase,
  ref: string,
  contextMemoryId?: string,
  options?: { includeDeleted?: boolean; contextFacts?: ContextMemoryFacts },
): Promise<{ id: string }> {
  try {
    const resolved = await resolveNodeRef(ctx.db, ref, contextMemoryId, options);
    const at = await ctx.db.node.findUnique({ where: { id: resolved.id }, select: { memoryId: true, loc: true } });
    if (at && !(await isMemoryReadableCached(ctx, at.memoryId)
      || branchAdmitsLoc((await nodeBranchScopes(ctx)).get(at.memoryId), at.loc))) {
      throw new NodeNotFoundError(ref);
    }
    return resolved;
  } catch (error) {
    if (await isConcealedNodeRefAmbiguity(ctx.db, error,
      async (memoryId, loc) => await isMemoryReadableCached(ctx, memoryId)
        || branchAdmitsLoc((await nodeBranchScopes(ctx)).get(memoryId), loc))) {
      throw new NodeNotFoundError(ref);
    }
    throw error;
  }
}
