/**
 * #470 (cor:api:100:01, "Omitted, in a search"): a search that names no memory leaves out the PUBLIC memories the caller
 * has no tie to. Direct reads are not touched: this is a SEARCH-scope predicate, never an access gate, and it is applied
 * on top of the readable set (`getAccessibleMemoryIds`, `PUBLIC_READABLE_ARM` and both access functions stay as they are).
 *
 * A TIE is any reason the caller could read the memory were it not public: an organization of theirs owns it or subscribes
 * to it, they hold a group membership, or it reaches them through an App they take part in. A platform role is not a tie
 * (the admin's tie is judged on the orgs they are a member of). Only a memory the PUBLIC arm admits can be left out; every
 * other readable memory is untouched. The one predicate serves the GraphQL id list, the MCP `null` ("see all") admin path
 * through the engine, and the MCP `allMemories` materialisation, so they cannot drift.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { getMemberOrgIds } from '../../../auth/lib/auth/memberOrgIds.js';
import { groupMemberMemoryWhere } from './groupMemberMemory.js';
import { memoryAccessRules } from './memoryAccessRules.js';
import { orgReadableArms, PUBLIC_READABLE_ARM } from './orgReadableMemory.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

/** Memories the caller has a tie to, as a Memory `where` (a public memory that matches it stays in a search). */
async function tieWhere(db: DbClient, caller: AuthContext): Promise<Prisma.MemoryWhereInput> {
  const arms: Prisma.MemoryWhereInput[] = [{ id: { in: [] } }];
  const userId = caller.userId;
  if (userId) {
    const restrictToOrgId = caller.impersonation?.orgId;
    const orgIds = await getMemberOrgIds(db, userId, restrictToOrgId);
    if (orgIds.length > 0) arms.push(...orgReadableArms(orgIds));
    arms.push(groupMemberMemoryWhere(userId, { restrictToOrgId }));
  }
  // The App fold: what the caller reaches through an App they take part in (the same rules the readable set folds in).
  const reach = [...(await memoryAccessRules().appIdReach.reach({ db, caller })).keys()];
  if (userId) reach.push(...await memoryAccessRules().workingMemoryReach.reach({ db, caller }));
  if (reach.length > 0) arms.push({ id: { in: reach } });
  return { OR: arms };
}

/**
 * The memories a search that names none leaves out: PUBLIC, readable only because they are public. Use it as
 * `{ NOT: await unrelatedPublicWhere(db, caller) }` on a Memory (or `memory: { NOT: ... }` on a Node).
 */
export async function unrelatedPublicWhere(db: DbClient, caller: AuthContext): Promise<Prisma.MemoryWhereInput> {
  return { AND: [PUBLIC_READABLE_ARM, { NOT: await tieWhere(db, caller) }] };
}

/** An id list with the memories a search that names none leaves out removed (the order of `ids` is kept). */
export async function withoutUnrelatedPublic(db: PrismaClient, caller: AuthContext, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const out = await db.memory.findMany({
    where: { id: { in: [...ids] }, ...(await unrelatedPublicWhere(db, caller)) },
    select: { id: true },
  });
  const left = new Set(out.map((m) => m.id));
  return ids.filter((id) => !left.has(id));
}
