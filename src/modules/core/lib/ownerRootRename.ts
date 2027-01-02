/**
 * The memory half of the two owner-root renames (#6161): a user's handle and an organization's URN. `platform` moves the
 * Agent and App rows afterwards, in the same transaction (`platform/lib/ownerRootHandlers.ts`), so the lock order stays
 * organization, memories, Agents, Apps (#5789). Each row set is locked, aliased and rewritten here, never split between
 * the two modules (hrn:node:hadronmemory.com:specs:cor:urn:030:01).
 */
import { Prisma } from '../../../generated/prisma/index.js';
import { MEMORY_REMOVAL_OPS, assertMemoriesMayBeRemoved } from './memoryRemoval.js';
import { lockUserRootedMemories } from './userRootedMemories.js';

/** `oldHandle` / `newHandle` as on `renameOwnerNamespacedUrns` (`platform/lib/ownerUrnRename.ts`). */
export async function renameUserMemories(
  tx: Prisma.TransactionClient,
  userId: string,
  oldHandle: string | null,
  newHandle: string,
): Promise<void> {
  const newPrefix = newHandle;
  const newColon = `${newPrefix}:`;

  // The reclaim erases each tombstone's nodes by FK cascade, so check question containment first.
  const reclaimed = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM memories WHERE deleted_at IS NOT NULL AND starts_with(urn, ${newColon})`;
  await assertMemoriesMayBeRemoved(
    tx,
    reclaimed.map((m) => m.id),
    MEMORY_REMOVAL_OPS.renameHandle,
  );
  await tx.$executeRaw`
    DELETE FROM memories
    WHERE deleted_at IS NOT NULL AND starts_with(urn, ${newColon})
  `;

  // #1079 — record what each row USED to be called, BEFORE the rewrite derives
  // the new URN from it and the old value is gone. Same ordering rule, same
  // mirror-the-WHERE-exactly rule, and the same reason as the org cascade in
  // `propagateOrgUrnRename`: an alias for a row the UPDATE skips claims a rename
  // that never happened, and a row rewritten without one is a silent 404 on
  // every URN published under the old handle.
  //
  // The reclaim DELETEs above run first and take their aliases with them, which
  // is correct: those rows are soft-deleted tombstones being hard-deleted, and
  // an alias to a row that no longer exists resolves to nothing anyway.
  // Three explicit statements rather than a loop over table names: a table name
  // cannot be a bound parameter, so a loop needs `$executeRawUnsafe` and string
  // interpolation. Spelling them out keeps every statement a parameterized
  // `$executeRaw` and matches `propagateOrgUrnRename` next door.
  // `replace(urn, '::', ':')` normalizes the alias KEY the way
  // `normalizeUrnForLookup` does for a bare stored urn (PR #1080 review,
  // Copilot P2). Rows may still hold the canonical `::` spelling from the
  // spec-021 migration window, while every resolver queries the single-colon
  // form — so an un-normalized key would be stored somewhere nothing ever looks.
  // Bulk SQL cannot call the TypeScript normalizer, hence the inline mirror.
  // #3196: created_at is written explicitly as UTC. The column is a naive
  // timestamp holding UTC, and its DEFAULT CURRENT_TIMESTAMP would land as the
  // session's wall time, hours off under a non-UTC session.
  await tx.$executeRaw`
    INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason, replaced_by_urn, created_at)
    SELECT gen_random_uuid()::text, replace(m.urn, '::', ':'), 'MEMORY'::"UrnAliasEntityType", m.id,
           'RENAME'::"UrnAliasReason", replace(${newPrefix} || substr(m.urn, strpos(m.urn, ':')), '::', ':'),
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)
    FROM memories m
    WHERE m.owner_user_id = ${userId} AND strpos(m.urn, ':') > 0
      AND NOT starts_with(m.urn, ${newColon})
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

  // `strpos(urn, ':')` is the 1-based index of the handle→slug colon;
  // `substr(urn, that)` keeps the colon + slug verbatim, so prepending the new
  // `@<handle>` prefix rewrites ANY stale prefix. `strpos > 0` skips a
  // malformed colon-less URN; `NOT starts_with(urn, newColon)` skips rows
  // already correct (idempotent — avoids a no-op write + `@unique` index churn).
  await tx.$executeRaw`
    UPDATE memories
    SET urn = ${newPrefix} || substr(urn, strpos(urn, ':'))
    WHERE owner_user_id = ${userId} AND strpos(urn, ':') > 0
      AND NOT starts_with(urn, ${newColon})
  `;
}

/**
 * #5671 (cor:urn:010:01): a private memory the organization owns but which is rooted under its own user's handle, a name
 * that user holds in the principal pool, is addressed as that user's: an organization rename leaves it where it is.
 */
function rootedUnderItsUsersHandle(oldOrgUrn: string): Prisma.Sql {
  return Prisma.sql`(m.class = 'private' AND EXISTS (
        SELECT 1 FROM users u JOIN principals p ON p.id = u.principal_id WHERE u.id = m.user_id
          AND split_part(m.urn, ':', 1) = p.name AND p.name = lower(u.handle) AND p.name <> lower(${oldOrgUrn})))`;
}

/** One memory an organization rename moves: its id, the address it has, and the address it gets. */
export interface MovingMemory { id: string; urn: string; newUrn: string }

/**
 * #9898: the ONE choice of the memories an organization rename moves and the address each gets, called by the rename
 * (`renameOrganizationMemories`, `lock: true`: the rows are locked in id order, #5671) and by its read-only preview
 * (`lock: false`: no lock, so the preview delays nobody). The two cannot choose different rows or addresses.
 */
export async function planOrganizationMemories(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  oldOrgUrn: string,
  newOrgUrn: string,
  opts: { lock: boolean },
): Promise<{ moving: MovingMemory[] }> {
  if (oldOrgUrn === newOrgUrn) return { moving: [] };
  const rows = await db.$queryRaw<{ id: string; urn: string }[]>`
    SELECT m.id, m.urn FROM memories m
    WHERE m.organization_id = ${organizationId} AND strpos(m.urn, ':') > 0
      AND NOT starts_with(m.urn, ${newOrgUrn} || ':')
      AND NOT ${rootedUnderItsUsersHandle(oldOrgUrn)}
    ORDER BY m.id
    ${opts.lock ? Prisma.sql`FOR UPDATE OF m` : Prisma.empty}
  `;
  // As the UPDATE below computes it: the new root, then everything from the first colon on, kept verbatim.
  return { moving: rows.map((m) => ({ id: m.id, urn: m.urn, newUrn: newOrgUrn + m.urn.slice(m.urn.indexOf(':')) })) };
}

/** #9898: how many of the organization's memories its rename leaves where they are, rooted under their user's handle. */
export async function countOrganizationMemoriesLeftUnderHandle(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  oldOrgUrn: string,
  newOrgUrn: string,
): Promise<number> {
  if (oldOrgUrn === newOrgUrn) return 0;
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM memories m
    WHERE m.organization_id = ${organizationId} AND strpos(m.urn, ':') > 0
      AND NOT starts_with(m.urn, ${newOrgUrn} || ':')
      AND ${rootedUnderItsUsersHandle(oldOrgUrn)}
  `;
  return row?.n ?? 0;
}

export async function renameOrganizationMemories(
  tx: Prisma.TransactionClient,
  organizationId: string,
  oldOrgUrn: string,
  newOrgUrn: string,
  createdBy: string | null,
): Promise<void> {
  if (oldOrgUrn === newOrgUrn) return;

  // #1079 — record what each child USED to be called, BEFORE rewriting it.
  //
  // Ordering is the whole of it: the UPDATE below derives the new urn from the
  // old one, so once it has run the old value is gone and unrecoverable. These
  // INSERTs therefore run first, in the same transaction, and each selects the
  // rows of its UPDATE EXACTLY (each table by the ids it locked, #5671 and
  // #5789) — an alias recorded for a row the UPDATE
  // skips would claim a rename that never happened, and a row rewritten without
  // an alias is the silent 404 this map exists to prevent. If those two
  // selections ever drift, they drift into one of those two bugs.
  //
  // This arm matters more than its size suggests: an org rename is the widest
  // rename there is, so it is the one that orphans a whole tenancy's published
  // URNs at once — including every node URN, which carries its memory's slug.
  //
  // ON CONFLICT keeps a rename back and forth from accumulating duplicate rows,
  // which would read as an ambiguous alias and start refusing a URN that
  // resolves to exactly one entity.
  // #5671: the memories' predicate reads the row's user and principal, which this transaction does not lock, so a handle
  // change committing between two statements would change their answer. The set is decided ONCE, here, and locked: the
  // alias INSERT and the UPDATE below both name these ids, and a row's urn cannot change between them.
  const { moving } = await planOrganizationMemories(tx, organizationId, oldOrgUrn, newOrgUrn, { lock: true });
  const movingIds = moving.map((m) => m.id);
  // `replace(urn, '::', ':')` normalizes the alias KEY the way
  // `normalizeUrnForLookup` does for a bare stored urn (PR #1080 review,
  // Copilot P2). Rows may still hold the canonical `::` spelling from the
  // spec-021 migration window, while every resolver queries the single-colon
  // form — so an un-normalized key would be stored somewhere nothing ever looks.
  // Bulk SQL cannot call the TypeScript normalizer, hence the inline mirror.
  // #3196: created_at is written explicitly as UTC. The column is a naive
  // timestamp holding UTC, and its DEFAULT CURRENT_TIMESTAMP would land as the
  // session's wall time, hours off under a non-UTC session.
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
  // One bulk UPDATE per table, scoped to this org's rows by `organization_id`
  // alone. `strpos(urn, ':')` is the 1-based index of the first colon (the
  // org→slug boundary); `substr(urn, that)` keeps the colon and everything
  // after it verbatim (`::slug` stays `::slug`, legacy `:slug` stays `:slug`),
  // so prepending the new org URN rewrites ANY stale prefix — including one
  // that no longer matches the org's live URN. The `strpos > 0` guard skips
  // any malformed colon-less URN.
  //
  // `NOT starts_with(urn, ${newOrgUrn}:)` skips rows already at the target
  // prefix (PR #456 review): the rewrite is idempotent for them, so touching
  // them only burns a no-op write — MVCC dead tuple, WAL, and churn on the
  // `@unique` urn index. An org URN never contains a colon, so the trailing
  // `:` makes this an exact-boundary check: a row is skipped only when its
  // prefix already equals newOrgUrn (i.e. genuinely correct), never a row
  // that merely shares a leading substring.
  // Table/column names are the Prisma @@map targets.
  await tx.$executeRaw`
    UPDATE memories m
    SET urn = ${newOrgUrn} || substr(m.urn, strpos(m.urn, ':'))
    WHERE m.id = ANY(${movingIds}::text[])
  `;
}
