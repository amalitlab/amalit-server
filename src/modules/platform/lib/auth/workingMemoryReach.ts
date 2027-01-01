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
 * hadron-internal#130: the ONE statement of who owns an organization's Worker memory (cor:acl:010:01 R6): the organization's
 * OWNER. The reach below and the audit surface (`effectiveAccess`) both ask it, so they cannot drift.
 */
export const isWorkerMemoryOwnerRole = (role: string): boolean => role === 'OWNER';

/** hadron-internal#290: does the caller own the working memories of this App's Workers (the owner of a user-owned App, or the organization's OWNER)? */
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
 * A Worker's working memory is read and written by its current holder and its owner only (cor:acl:010:01 R2, R3, R6):
 * the OWNER of the organization that owns the App (a memory of an organization's App has no owner of its own, so its
 * organization's OWNER takes the role, R6; the tenant of the row is checked below), or the owner of a user-owned App. An
 * organization ADMIN does not reach it by the role (hadron-internal#130). The memory must belong to the same App and
 * tenant owner as the live casting.
 */
export async function getWorkerMemoryAccess(
  db: DbClient,
  auth: Pick<AuthContext, 'userId' | 'impersonation'> & { membershipReadsCache?: MembershipReads },
  /** #7109: judge only the workers of these memories. */
  onlyIds?: readonly string[],
): Promise<string[]> {
  if (!auth.userId) return [];
  const orgIds = (await liveMembershipsOf(db, auth.userId, auth.impersonation?.orgId, auth.membershipReadsCache))
    .filter((m) => isWorkerMemoryOwnerRole(m.role)).map((m) => m.organizationId);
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

/**
 * hadron-internal#130: an organization's ADMIN or OWNER sees the RECORD of a Worker's working memory (name, owner,
 * settings) and keeps the acts on the memory itself, though the ADMIN reads and writes nothing inside it (the contents
 * reach is `getWorkerMemoryAccess`). The row must be one Worker's own memory of a live App the organization owns.
 */
export async function orgManagerSeesWorkerRecord(
  db: DbClient,
  auth: Pick<AuthContext, 'userId' | 'impersonation'> & { membershipReadsCache?: MembershipReads },
  memoryId: string,
  organizationId: string,
): Promise<boolean> {
  if (!auth.userId) return false;
  const rows = await liveMembershipsOf(db, auth.userId, auth.impersonation?.orgId, auth.membershipReadsCache);
  if (!rows.some((m) => m.organizationId === organizationId && isOrgManagerRole(m.role))) return false;
  return (await db.worker.count({
    where: { memoryId, app: { organizationId, deletedAt: null, uninstalledAt: null } },
  })) > 0;
}
