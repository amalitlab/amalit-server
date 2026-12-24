/**
 * #5412 section 5 (gate rulings issuecomment-7238580841 and issuecomment-7238581276): the MCP side of the branch arm. A memory a
 * pure App key reads ONLY through `memory.read` grants that carry a `branch` is a branch-only memory: MCP's node read tools
 * (`amalit_get_node`, `amalit_get_nodes`, `amalit_list_nodes`, `amalit_find_nodes`) admit its nodes inside the branch, and every
 * other MCP door keeps refusing it, because it never joins the MCP principal access ({@link canReadMemory} stays false for it).
 *
 * Computed per call, never cached across calls: a revoked or expired grant holds from the caller's next call.
 *
 * #6153 S5: moved down from `platform/mcp/branchRead.ts` unchanged, except that the grants' detail is asked through the
 * register (`readGrantReach.reachDetail`, core/needs.ts) on the client the caller hands over (the read transaction of
 * `readProjection.ts`).
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { NO_BRANCHES, branchOnly, type BranchScopes } from '../lib/auth/branchRead.js';
import { memoryAccessRules } from '../lib/auth/memoryAccessRules.js';
import { EXPLICIT_REF, canReadMemory, gateCaller, refusedKeyBinding } from './access-control.js';

/** Memory id → the branch prefixes, for every memory this caller reads only in part (whole-memory routes always win). */
export async function mcpNodeBranchScopes(db: PrismaClient, auth: AuthContext): Promise<BranchScopes> {
  // hadron-internal#122: the caller the other MCP gates judge (its session binding as gateCaller reads it); a refused
  // binding reaches nothing, a branch included.
  auth = gateCaller(auth);
  if (refusedKeyBinding(auth)) return NO_BRANCHES;
  const detail = await memoryAccessRules().readGrantReach.reachDetail({ db, caller: auth });
  if (detail.branches.size === 0) return NO_BRANCHES;
  const whole: string[] = [];
  for (const id of detail.branches.keys()) {
    if (await canReadMemory(db, auth, id, EXPLICIT_REF)) whole.push(id);
  }
  return branchOnly(detail.branches, whole);
}

/** The branch prefixes `memoryId` is read under by this caller, or undefined when it is read whole or not at all. */
export async function mcpBranchPrefixesFor(db: PrismaClient, auth: AuthContext, memoryId: string): Promise<readonly string[] | undefined> {
  auth = gateCaller(auth); // hadron-internal#122, as above
  if (refusedKeyBinding(auth)) return undefined;
  const detail = await memoryAccessRules().readGrantReach.reachDetail({ db, caller: auth, onlyIds: [memoryId] });
  const prefixes = detail.branches.get(memoryId);
  if (!prefixes || prefixes.length === 0) return undefined;
  if (await canReadMemory(db, auth, memoryId, EXPLICIT_REF)) return undefined;
  return prefixes;
}
