import type { PrismaClient, Prisma } from '../../../../generated/prisma/index.js';
import { memoryAccessRules } from './memoryAccessRules.js';

/**
 * #8991 (cor:acl:010:01): the candidate ids a platform ADMIN/OWNER's readable list adds for an App the caller is a MEMBER of.
 *
 * The admin branch lists "every live memory except {@link foreignIdentityScopedMemoryFilter}", and that filter drops every
 * memory a person owns, which includes the team space of a user-owned App the admin is a member of (and that App's install
 * memory). The role adds nothing to what a membership gives and takes nothing away, so those rows come back as CANDIDATES
 * here, and the canonical row gate judges them (it admits a team space through `personOwnedAppIdMembers`, an install memory
 * through `installedRow`). Nothing here admits a row, and the filter itself stays as it is.
 *
 * - the team space goes through `personOwnedAppIdMembers.members` (the one definition: live App, owner match, not a Worker's
 *   working memory, nothing under impersonation), so this list cannot drift from it;
 * - the install memory is a candidate only; its audience rule decides (a deleted or uninstalled App reads nothing);
 * - an admin who is not a member has no `app_members` row, so gets nothing from the role.
 *
 * Every surface that builds an admin's list calls this: MCP and GraphQL `getAccessibleMemoryIds` (global search reads them).
 */
export async function memberAppSpaceCandidateIds(
  db: PrismaClient | Prisma.TransactionClient,
  caller: { userId?: string | null; impersonation?: unknown },
  opts: { onlyIds?: readonly string[] } = {},
): Promise<string[]> {
  if (!caller.userId || caller.impersonation) return [];
  const rows = await db.memory.findMany({
    where: {
      deletedAt: null,
      ...(opts.onlyIds ? { id: { in: [...opts.onlyIds] } } : {}),
      ownerUserId: { not: caller.userId },
      OR: [
        { class: 'app', userMemoryOfAgentId: null },
        { class: 'system', isInstallMemory: true },
      ],
      app: { is: { deletedAt: null, uninstalledAt: null, ownerUserId: { not: null }, members: { some: { userId: caller.userId } } } },
    },
    select: { id: true, class: true, appId: true, ownerUserId: true, userMemoryOfAgentId: true },
  });
  const spaces = rows.filter((row) => row.class === 'app');
  const members = spaces.length
    ? await memoryAccessRules().personOwnedAppIdMembers.members({ db, caller: caller as never, rows: spaces })
    : new Set<string>();
  return rows.filter((row) => row.class !== 'app' || members.has(row.id)).map((row) => row.id);
}
