import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { findLiveMemoryShare } from '../memoryShareEnd.js';

/**
 * Does `userId` reach a PERSONAL memory through a MemoryShare grant (#778)?
 *
 * The one share predicate (cor:acl:010:01 "Where it is enforced": one shared memory-authorization check). The
 * single-memory counterpart of the grantee clause in GraphQL's `getAccessibleMemoryIds`, asked by `Query.memory`
 * (read), `canReadMemoryRecord`, `requireMemoryWriteAccess` (writer shares) and, since #6352, by MCP's
 * `canReadMemoryRow` and `canWriteToMemory` (`core/mcp/access-control.ts`), which decide which callers may ask it.
 * Mirrors the share rule in `createMemoryShare`: an org-owned personal memory is shareable only within its org, so a
 * grantee must ALSO be a current member of that org. This keeps the read/write gate in lockstep with the create rule
 * and means a legacy or revoked-membership cross-org share can't admit a non-member (which would also expose the
 * org's nested app/key/member objects via `Memory.organization`).
 *
 * Only `personal` is shareable (`private` never is). #5389: a personal memory made in an App (`userMemoryOfAgentId`
 * set, which `chk_memory_personal_agent_id` requires whenever `app_id` is) is shared exactly like a free-standing one:
 * the share alone admits, at its role, with no AgentSubscription licence (cor:dmo:060:20 and its S6, "unless the
 * therapist shares it"; cor:acl:010:01; the specs engineer's read on #5389). Before #5389 such a share was accepted and
 * listed to its grantor but granted nothing here.
 *
 * Moved here from `resolvers.helpers.ts` by #6352 (which re-exports it), so the MCP gate asks this copy, not a second.
 *
 * @param opts.requireWrite when true, only a `writer` share qualifies.
 */
export async function granteeShareAccess(
  db: PrismaClient,
  userId: string,
  memory: {
    id: string;
    class: string;
    organizationId: string | null;
    userMemoryOfAgentId: string | null;
  },
  opts?: { requireWrite?: boolean },
): Promise<boolean> {
  if (memory.class !== 'personal') return false;
  // #6561: a share past its end time admits nobody (one statement, the database clock).
  const share = await findLiveMemoryShare(db, memory.id, userId);
  if (!share) return false;
  if (opts?.requireWrite && share.role !== 'writer') return false;
  // Free-standing (org-less) personal memory — the share alone admits.
  if (memory.organizationId === null) return true;
  // Org-owned — the grantee must still be a current member of the org.
  const member = await db.orgMember.findFirst({
    where: { organizationId: memory.organizationId, userId, ...LIVE_ORG_MEMBERSHIP },
    select: { userId: true },
  });
  return !!member;
}
