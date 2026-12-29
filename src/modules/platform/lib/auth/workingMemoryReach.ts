/**
 * #6153 (S4): the working memories a caller holds or manages, moved here from `core/mcp/access-control.ts` with its text
 * unchanged. `core`'s gate asks it through its register of access rules (`core/needs.ts`, the rule
 * `workingMemoryReach`), filled by `platform`'s record (`./memoryAccessRules.ts`).
 */
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { isOrgManagerRole, liveMembershipsOf, type MembershipReads } from '../../../auth/lib/auth/liveMemberships.js';
import { isAppTenantRow } from '../../../core/lib/auth/appIdTenant.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

/**
 * hadron-internal#130 / #290: the ONE statement of who owns an organization's Worker memory (cor:acl:010:01 R6): the
 * organization's OWNER, who assumes the owner role of a memory with none of its own. The owner of a user-owned App is its
 * owner by `App.ownerUserId` (R3). `callerOwnsWorkerMemory` asks it, and so does `getWorkerMemoryAccess` once #130 lands.
 */
export const isWorkerMemoryOwnerRole = (role: string): boolean => role === 'OWNER';

/** Does the caller own the working memories of this App's Workers (the owner of a user-owned App, or the organization's OWNER)? */
export async function callerOwnsWorkerMemory(
  db: DbClient,
  auth: Pick<AuthContext, 'userId' | 'impersonation'> & { membershipReadsCache?: MembershipReads },
  app: { ownerUserId: string | null; organizationId: string | null },
): Promise<boolean> {
  if (!auth.userId) return false;
  if (app.ownerUserId !== null) return app.ownerUserId === auth.userId;
  if (app.organizationId === null) return false;
  const rows = await liveMembershipsOf(db, auth.userId, auth.impersonation?.orgId, auth.membershipReadsCache);
  return rows.some((m) => m.organizationId === app.organizationId && isWorkerMemoryOwnerRole(m.role));
}

/**
 * Worker working-memory access for its current holder and App managers
 * (cor:acl:010:01), including a user-owned App's distinct holder. The memory
 * must belong to the same App and tenant owner as the live casting.
 */
export async function getWorkerMemoryAccess(
  db: DbClient,
  auth: Pick<AuthContext, 'userId' | 'impersonation'> & { membershipReadsCache?: MembershipReads },
  /** #7109: judge only the workers of these memories. */
  onlyIds?: readonly string[],
): Promise<string[]> {
  if (!auth.userId) return [];
  const orgIds = (await liveMembershipsOf(db, auth.userId, auth.impersonation?.orgId, auth.membershipReadsCache))
    .filter((m) => isOrgManagerRole(m.role)).map((m) => m.organizationId);
  const workers = await db.worker.findMany({
    where: {
      memoryId: onlyIds ? { in: [...onlyIds] } : { not: null },
      app: { deletedAt: null, uninstalledAt: null },
      OR: [
        ...(!auth.impersonation ? [
          { heldByUserId: auth.userId, retiredAt: null },
          { app: { ownerUserId: auth.userId } },
        ] : []),
        { app: { organizationId: { in: orgIds } } },
      ],
    },
    select: { memoryId: true, appId: true, app: { select: { ownerUserId: true, organizationId: true } } },
  });
  if (workers.length === 0) return [];
  const memories = await db.memory.findMany({
    where: {
      id: { in: workers.map((w) => w.memoryId!).filter(Boolean) },
      class: 'app', deletedAt: null, userMemoryOfAgentId: null,
    },
    select: { id: true, appId: true, ownerUserId: true, organizationId: true },
  });
  const valid = new Map(memories.map((m) => [m.id, m]));
  return workers.filter((w) => {
    const memory = valid.get(w.memoryId!);
    return !!memory && memory.appId === w.appId && memory.ownerUserId === w.app.ownerUserId
      && isAppTenantRow(memory, w.app);
  }).map((w) => w.memoryId!);
}
