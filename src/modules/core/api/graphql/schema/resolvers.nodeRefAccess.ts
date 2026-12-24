import type { Context, ContextBase } from './resolvers.helpers.js';
import { isMemoryReadableCached, nodeBranchScopes, requireMemoryWriteAccess } from './resolvers.helpers.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveNodeRef, isConcealedNodeRefAmbiguity, type ContextMemoryFacts } from '../../../lib/entityRef/nodeRef.js';
import { branchAdmitsLoc } from '../../../lib/auth/locPrefix.js';

/**
 * #48: a caller the memory's WRITE gate admits for this node already holds the node's address (a metadata-only write into an
 * install memory, an App run's prefix-scoped write grant #2484), so it is not an existence oracle and its write must still
 * resolve; the write door then decides the rest. Only an ordinary denial counts as "no"; any other error propagates.
 */
async function maySeeThroughWrite(ctx: ContextBase, memoryId: string, loc: string): Promise<boolean> {
  try {
    await requireMemoryWriteAccess({ ...ctx, installWritePreflight: true }, memoryId, { loc, verb: 'update' });
    return true;
  } catch (error) {
    // An anonymous caller holds no write right either: it is a "no", and the ref answers as a missing one.
    if (isAuthorizationDenial(error) || (error as { extensions?: { code?: string } })?.extensions?.code === 'UNAUTHENTICATED') return false;
    throw error;
  }
}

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
 *
 * `concealUnreadable: false` is the opt-out, for three doors that decide for themselves. Two run doors whose refusal order is ruled
 * (runTask, importNode(taskRef:): #5077 acceptance 2 and 3, #7701) keep answering FORBIDDEN / ENTRY_NOT_IN_ORG for an entry node the
 * caller cannot read: a known residual, tracked in hadron-internal#223. deleteComment resolves with no read gate on purpose (the
 * author's right to delete their own comment survives losing all access, #1765, cor:dmo:110:16) and answers every miss with its own
 * concealed COMMENT_NOT_FOUND. Do not copy the opt-out to a new caller.
 */
export async function resolveNodeRefForCaller(
  ctx: ContextBase,
  ref: string,
  contextMemoryId?: string,
  options?: { includeDeleted?: boolean; contextFacts?: ContextMemoryFacts; concealUnreadable?: boolean },
): Promise<{ id: string }> {
  try {
    const resolved = await resolveNodeRef(ctx.db, ref, contextMemoryId, options);
    const at = await ctx.db.node.findUnique({ where: { id: resolved.id }, select: { id: true, memoryId: true, loc: true } });
    if (at && options?.concealUnreadable !== false && !(await isMemoryReadableCached(ctx, at.memoryId)
      || branchAdmitsLoc((await nodeBranchScopes(ctx)).get(at.memoryId), at.loc)
      || await maySeeThroughWrite(ctx, at.memoryId, at.loc))) {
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
