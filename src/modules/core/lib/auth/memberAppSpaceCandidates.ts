import type { Prisma } from '../../../../generated/prisma/index.js';
import { credentialAppId } from '../../../auth/lib/auth/runPrincipal.js';

/**
 * #8991 (cor:acl:010:01): the candidate rows a platform ADMIN/OWNER's readable list adds for an App the caller is a MEMBER of.
 *
 * The admin branch lists "every live memory except {@link foreignIdentityScopedMemoryFilter}", and that filter drops every
 * memory a person owns, which includes the team space of a user-owned App the admin is a member of (and that App's install
 * memory). The role adds nothing to what a membership gives and takes nothing away, so those rows come back as CANDIDATES,
 * as an `OR` arm of the ONE candidate query (no extra round trip: the database-operations budget, #7101, only falls), and the
 * canonical row gate judges each one (a team space through `personOwnedAppIdMembers`, which holds the live-App, owner-match,
 * not-a-Worker's-or-session's-memory and membership clauses; an install memory through `installedRow`). Nothing here admits a
 * row, and the filter itself stays as it is.
 *
 * - an admin who is not a member has no `app_members` row, so the arm matches nothing for them;
 * - none for an impersonation (`userId` is the TARGET there; the rule refuses it too) or a caller with no user;
 * - a deleted or uninstalled App, or an organization's App, matches nothing.
 *
 * Every surface that builds an admin's list ORs this in: MCP and GraphQL `getAccessibleMemoryIds` (global search reads them).
 */
export function memberAppSpaceWhere(
  caller: { userId?: string | null; impersonation?: unknown; appId?: string | null; appKeyId?: string | null; clientId?: string | null },
): Prisma.MemoryWhereInput | undefined {
  if (!caller.userId || caller.impersonation) return undefined;
  const scopedTo = credentialAppId(caller); // hadron-internal#287
  return {
    ...(scopedTo ? { appId: scopedTo } : {}),
    ownerUserId: { not: caller.userId },
    OR: [
      { class: 'app', userMemoryOfAgentId: null },
      { class: 'system', isInstallMemory: true },
    ],
    app: { is: { deletedAt: null, uninstalledAt: null, ownerUserId: { not: null }, members: { some: { userId: caller.userId } } } },
  };
}
