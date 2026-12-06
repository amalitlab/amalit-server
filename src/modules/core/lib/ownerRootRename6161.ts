/** Core-owned parts of the owner-root cascades (#6161). All writes use the caller's transaction. */
import type { Prisma } from '../../../generated/prisma/index.js';
import { assertOwnerRootReclaimSafe } from './ownerRootSafety6161.js';
import { lockUserRootedMemories } from './userRootedMemories.js';

export async function renameUserMemories(tx: Prisma.TransactionClient, userId: string, oldHandle: string | null, newHandle: string): Promise<void> {
  const newPrefix = newHandle;
  const newColon = `${newPrefix}:`;
  // #1468 — the reclaim erases each tombstone's nodes by FK cascade, so a
  // deleted mint-stamped corpus still holding a protected spec refuses it.
  const reclaimed = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM memories WHERE deleted_at IS NOT NULL AND starts_with(urn, ${newColon}) ORDER BY id FOR UPDATE`;
  await assertOwnerRootReclaimSafe(
    tx,
    reclaimed.map((m) => m.id),
    'rename the handle over the deleted corpus holding',
    'Choose a different handle; the deleted corpus keeps its address.',
  );
  const reclaimedIds = reclaimed.map(row => row.id);
  await tx.$executeRaw`
    DELETE FROM memories WHERE id = ANY(${reclaimedIds}::text[])
  `;
  // Decide and lock the owned set once: the alias insert and update must name the same rows (#6161).
  const ownedIds = (await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM memories WHERE owner_user_id = ${userId} AND strpos(urn, ':') > 0
      AND NOT starts_with(urn, ${newColon}) ORDER BY id FOR UPDATE`).map(row => row.id);
  await tx.$executeRaw`
    INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason, replaced_by_urn, created_at)
    SELECT gen_random_uuid()::text, replace(m.urn, '::', ':'), 'MEMORY'::"UrnAliasEntityType", m.id,
           'RENAME'::"UrnAliasReason", replace(${newPrefix} || substr(m.urn, strpos(m.urn, ':')), '::', ':'),
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
    FROM memories m
    WHERE m.id = ANY(${ownedIds}::text[])
    ON CONFLICT (urn, entity_type, entity_id)
      DO UPDATE SET replaced_by_urn = EXCLUDED.replaced_by_urn
  `;
  // #5683 (D-2026-12-01-R3): a promoted private memory rooted under the old handle is organization-owned, so the
  // `owner_user_id` statements miss it. Decide and lock its set once; the alias and the rewrite both name these ids.
  const promoted = (await lockUserRootedMemories(tx, userId, oldHandle)).filter((m) => !m.urn.startsWith(newColon));
  const promotedIds = promoted.map((m) => m.id);
  await tx.$executeRaw`
    INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason, replaced_by_urn, created_at)
    SELECT gen_random_uuid()::text, replace(m.urn, '::', ':'), 'MEMORY'::"UrnAliasEntityType", m.id,
           'RENAME'::"UrnAliasReason", replace(${newPrefix} || substr(m.urn, strpos(m.urn, ':')), '::', ':'),
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
    FROM memories m
    WHERE m.id = ANY(${promotedIds}::text[])
    ON CONFLICT (urn, entity_type, entity_id)
      DO UPDATE SET replaced_by_urn = EXCLUDED.replaced_by_urn
  `;
  await tx.$executeRaw`
    UPDATE memories
    SET urn = ${newPrefix} || substr(urn, strpos(urn, ':'))
    WHERE id = ANY(${promotedIds}::text[])
  `;
  await tx.$executeRaw`
    UPDATE memories
    SET urn = ${newPrefix} || substr(urn, strpos(urn, ':'))
    WHERE id = ANY(${ownedIds}::text[])
  `;

}

export async function renameOrganizationMemories(tx: Prisma.TransactionClient, organizationId: string, oldOrgUrn: string, newOrgUrn: string, createdBy: string | null): Promise<void> {
  if (oldOrgUrn === newOrgUrn) return;
  // #5671: the memories' predicate reads the row's user and principal, which this transaction does not lock, so a handle
  // change committing between two statements would change their answer. The set is decided ONCE, here, and locked: the
  // alias INSERT and the UPDATE below both name these ids, and a row's urn cannot change between them.
  const moving = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM memories m
    WHERE m.organization_id = ${organizationId} AND strpos(m.urn, ':') > 0
      AND NOT starts_with(m.urn, ${newOrgUrn} || ':')
      AND NOT (m.class = 'private' AND EXISTS (
        SELECT 1 FROM users u JOIN principals p ON p.id = u.principal_id WHERE u.id = m.user_id
          AND split_part(m.urn, ':', 1) = p.name AND p.name = lower(u.handle) AND p.name <> lower(${oldOrgUrn})))
    ORDER BY m.id
    FOR UPDATE OF m
  `;
  const movingIds = moving.map((m) => m.id);
  await tx.$executeRaw`
    INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason, replaced_by_urn, created_by, created_at)
    SELECT gen_random_uuid()::text, replace(m.urn, '::', ':'), 'MEMORY'::"UrnAliasEntityType", m.id,
           'ORG_RENAME_CASCADE'::"UrnAliasReason",
           replace(${newOrgUrn} || substr(m.urn, strpos(m.urn, ':')), '::', ':'), ${createdBy},
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
    FROM memories m
    WHERE m.id = ANY(${movingIds}::text[])
    ON CONFLICT (urn, entity_type, entity_id)
      DO UPDATE SET replaced_by_urn = EXCLUDED.replaced_by_urn
  `;
  await tx.$executeRaw`
    UPDATE memories m
    SET urn = ${newOrgUrn} || substr(m.urn, strpos(m.urn, ':'))
    WHERE m.id = ANY(${movingIds}::text[])
  `;

}

/** Record platform-owned alias rows while their source rows remain locked (#6161). */
export async function recordUrnRenameBulk(tx: Prisma.TransactionClient, rows: Array<{ urn: string; entityType: 'AGENT' | 'APP'; entityId: string; replacedByUrn: string }>, reason: 'RENAME' | 'ORG_RENAME_CASCADE', createdBy: string | null): Promise<void> {
  const agents = rows.filter(row => row.entityType === 'AGENT');
  const apps = rows.filter(row => row.entityType === 'APP');
  await tx.$executeRaw`
    INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason, replaced_by_urn, created_by, created_at)
    SELECT gen_random_uuid()::text, replace(x.urn, '::', ':'), 'AGENT'::"UrnAliasEntityType", x."entityId",
           ${reason}::"UrnAliasReason", replace(x."replacedByUrn", '::', ':'), ${createdBy},
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
    FROM jsonb_to_recordset(${JSON.stringify(agents)}::jsonb) AS x(urn text, "entityId" text, "replacedByUrn" text)
    ON CONFLICT (urn, entity_type, entity_id) DO UPDATE SET replaced_by_urn = EXCLUDED.replaced_by_urn
  `;
  await tx.$executeRaw`
    INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason, replaced_by_urn, created_by, created_at)
    SELECT gen_random_uuid()::text, replace(x.urn, '::', ':'), 'APP'::"UrnAliasEntityType", x."entityId",
           ${reason}::"UrnAliasReason", replace(x."replacedByUrn", '::', ':'), ${createdBy},
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
    FROM jsonb_to_recordset(${JSON.stringify(apps)}::jsonb) AS x(urn text, "entityId" text, "replacedByUrn" text)
    ON CONFLICT (urn, entity_type, entity_id) DO UPDATE SET replaced_by_urn = EXCLUDED.replaced_by_urn
  `;
}
