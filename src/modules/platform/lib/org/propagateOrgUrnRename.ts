/** Platform-owned organization cascade (#6161), after core's memory locks and writes. */
import type { Prisma } from '../../../../generated/prisma/index.js';
import { recordUrnRenameBulk, renameOrganizationMemories } from '../../../core/lib/ownerRootRename6161.js';

export async function renameOrganizationPlatformUrns(tx: Prisma.TransactionClient, organizationId: string, oldOrgUrn: string, newOrgUrn: string, options?: { createdBy?: string | null }): Promise<void> {
  if (oldOrgUrn === newOrgUrn) return;
  const createdBy = options?.createdBy ?? null;
  const movingAgents = (await tx.$queryRaw<{ id: string; urn: string }[]>`
    SELECT a.id, a.urn FROM agents a
    WHERE a.organization_id = ${organizationId} AND strpos(a.urn, ':') > 0
      AND NOT starts_with(a.urn, ${newOrgUrn} || ':')
    ORDER BY a.id
    FOR UPDATE OF a
  `);
  const movingApps = (await tx.$queryRaw<{ id: string; urn: string }[]>`
    SELECT ap.id, ap.urn FROM apps ap
    WHERE ap.organization_id = ${organizationId} AND strpos(ap.urn, ':') > 0
      AND NOT starts_with(ap.urn, ${newOrgUrn} || ':')
    ORDER BY ap.id
    FOR UPDATE OF ap
  `);
  const movingAgentIds = movingAgents.map(row => row.id);
  const movingAppIds = movingApps.map(row => row.id);
  await recordUrnRenameBulk(tx, [
    ...movingAgents.map(row => ({ urn: row.urn, entityType: 'AGENT' as const, entityId: row.id, replacedByUrn: newOrgUrn + row.urn.slice(row.urn.indexOf(':')) })),
    ...movingApps.map(row => ({ urn: row.urn, entityType: 'APP' as const, entityId: row.id, replacedByUrn: newOrgUrn + row.urn.slice(row.urn.indexOf(':')) })),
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

export async function propagateOrgUrnRename(tx: Prisma.TransactionClient, organizationId: string, oldOrgUrn: string, newOrgUrn: string, options?: { createdBy?: string | null }): Promise<void> {
  await renameOrganizationMemories(tx, organizationId, oldOrgUrn, newOrgUrn, options?.createdBy ?? null);
  await renameOrganizationPlatformUrns(tx, organizationId, oldOrgUrn, newOrgUrn, options);
}
