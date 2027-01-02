import { Prisma } from '../../../../generated/prisma/index.js';
import { recordUrnRenameBulk } from '../../../core/lib/urnAlias.js';
import { renameOrganizationMemories } from '../../../core/lib/ownerRootRename.js';

/** One Agent or App an organization rename moves: its id, the address it has, and the address it gets. */
export interface MovingPlatformRow { id: string; urn: string; newUrn: string }

/**
 * #9898: the ONE choice of the Agents and Apps an organization rename moves and the address each gets, called by the rename
 * (`lock: true`, below) and by its read-only preview (`lock: false`: no lock, so the preview delays nobody).
 */
export async function planOrganizationPlatformUrns(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  oldOrgUrn: string,
  newOrgUrn: string,
  opts: { lock: boolean },
): Promise<{ agents: MovingPlatformRow[]; apps: MovingPlatformRow[] }> {
  if (oldOrgUrn === newOrgUrn) return { agents: [], apps: [] };
  const agents = await db.$queryRaw<{ id: string; urn: string }[]>`
    SELECT a.id, a.urn FROM agents a
    WHERE a.organization_id = ${organizationId} AND strpos(a.urn, ':') > 0
      AND NOT starts_with(a.urn, ${newOrgUrn} || ':')
    ORDER BY a.id
    ${opts.lock ? Prisma.sql`FOR UPDATE OF a` : Prisma.empty}
  `;
  const apps = await db.$queryRaw<{ id: string; urn: string }[]>`
    SELECT ap.id, ap.urn FROM apps ap
    WHERE ap.organization_id = ${organizationId} AND strpos(ap.urn, ':') > 0
      AND NOT starts_with(ap.urn, ${newOrgUrn} || ':')
    ORDER BY ap.id
    ${opts.lock ? Prisma.sql`FOR UPDATE OF ap` : Prisma.empty}
  `;
  // As the UPDATEs compute it: the new root, then everything from the first colon on.
  const reRooted = (r: { id: string; urn: string }) => ({ ...r, newUrn: newOrgUrn + r.urn.slice(r.urn.indexOf(':')) });
  return { agents: agents.map(reRooted), apps: apps.map(reRooted) };
}

/** The Agent and App half (#6161). `core`'s `renameOrganizationMemories` runs first and holds the memory rows. */
export async function renameOrganizationPlatformUrns(
  tx: Prisma.TransactionClient,
  organizationId: string,
  oldOrgUrn: string,
  newOrgUrn: string,
  options?: { createdBy?: string | null },
): Promise<void> {
  if (oldOrgUrn === newOrgUrn) return;
  const createdBy = options?.createdBy ?? null;

  // #5789: the Agent and App arms are decided and locked the same way, after the memories (lock order organization ->
  // memories -> agents -> apps, each set in id order). Without the lock, a single rename committing between the alias
  // INSERT and the UPDATE was overwritten with no alias for the URN it wrote (hrn:node:hadronmemory.com:specs:cor:urn:030:01).
  // The alias INSERTs below run after these locks, so each reads the URN the row holds now, and the UPDATEs name the same
  // ids. `updateAgent` and `updateApp` hold the organization row FOR SHARE before their own row locks, so through the
  // public doors they serialize on the organization row; these locks keep any writer that does not take it out too.
  const { agents: movingAgents, apps: movingApps } = await planOrganizationPlatformUrns(tx, organizationId, oldOrgUrn, newOrgUrn, { lock: true });
  const movingAgentIds = movingAgents.map((a) => a.id);
  const movingAppIds = movingApps.map((ap) => ap.id);
  await recordUrnRenameBulk(tx, [
    ...movingAgents.map((a) => ({ urn: a.urn, entityType: 'AGENT' as const, entityId: a.id, replacedByUrn: a.newUrn })),
    ...movingApps.map((ap) => ({ urn: ap.urn, entityType: 'APP' as const, entityId: ap.id, replacedByUrn: ap.newUrn })),
  ], 'ORG_RENAME_CASCADE', createdBy);
  await tx.$executeRaw`
    UPDATE agents
    SET urn = ${newOrgUrn} || substr(urn, strpos(urn, ':'))
    WHERE id = ANY(${movingAgentIds}::text[])
  `;
  await tx.$executeRaw`
    UPDATE apps
    SET urn = ${newOrgUrn} || substr(urn, strpos(urn, ':'))
    WHERE id = ANY(${movingAppIds}::text[])
  `;
}

/**
 * Rewrite the denormalized org-slug prefix on every Memory, Agent and App URN
 * owned by an organization after its own URN is renamed (issue #337).
 *
 * An org's URN is baked into each child's `urn` column at creation. The
 * canonical form is `<orgUrn>::<slug>`, but legacy rows may store the pre-021
 * single-colon form `<orgUrn>:<slug>` (`normalizeUrnForLookup` collapses
 * `::`→`:`).
 *
 * **Scope by foreign key, not by matching the current org URN.** Every row we
 * rewrite is selected purely by `organization_id`, and the prefix we strip is
 * "everything up to the first colon" — not `<currentOrgUrn>:`. This is the fix
 * for a real drift bug: if a child row's prefix ever diverges from the org's
 * live URN (e.g. a rename that predated this cascade, or a direct DB edit), a
 * prefix-matched rewrite keyed on the *current* org URN would skip that row
 * forever, and every subsequent rename would widen the gap. FK-scoping heals
 * such rows instead of stranding them. `validateOrgRoot` guarantees an org URN
 * never contains a colon, so the first colon is an unambiguous org→slug
 * boundary; keeping everything from that colon onward preserves the `::` vs
 * legacy `:` form verbatim.
 *
 * One exception to the FK scope (#5671, hrn:node:hadronmemory.com:specs:cor:urn:010:01):
 * a private memory the organization owns but which is rooted under its own
 * user's handle, a name that user holds in the principal pool (the test the
 * promotion applies, `userHandleRoot`), is addressed as that user's, so it is
 * left alone. A root that only happens to match an unheld handle is a stale
 * prefix and is healed. A handle equal to the organization's current URN is not
 * a user root: that is the promotion's organization-root fallback, and it moves
 * with the organization.
 *
 * Only these three tables store a URN string — Node/Edge URNs and installed-agent
 * URNs are composed on read and self-heal once the parents are fixed. Each table
 * is one bulk `UPDATE` (O(1) round-trips, not O(N) per child) inside the caller's
 * transaction, so the org rename and the child rewrite commit (or roll back)
 * together; a rewritten URN colliding with a `@unique` row aborts the whole
 * rename.
 *
 * **Test seam (#7237).** No production code calls this. The owner-root hooks run `core`'s `renameOrganizationMemories`
 * and `platform`'s `renameOrganizationPlatformUrns` as two handlers (`ownerRootHandlers.ts`, registered in
 * `src/composition/hooks.ts`); this runs both in one transaction for the tests that want the whole cascade. A test of
 * the platform half alone calls the handler (`platformOwnerRootHandlers6161.test.ts`).
 */
export async function propagateOrgUrnRename(
  tx: Prisma.TransactionClient,
  organizationId: string,
  oldOrgUrn: string,
  newOrgUrn: string,
  options?: { createdBy?: string | null },
): Promise<void> {
  await renameOrganizationMemories(tx, organizationId, oldOrgUrn, newOrgUrn, options?.createdBy ?? null);
  await renameOrganizationPlatformUrns(tx, organizationId, oldOrgUrn, newOrgUrn, options);
}
