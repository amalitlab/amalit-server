/**
 * The handlers `core` registers for `auth`'s owner-root hooks (#6161): the memory half of each cascade, and the
 * organization's own alias. They run before `platform`'s, in the caller's transaction (`src/composition/hooks.ts`).
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { isOrganizationRootRenamed, type OwnerRootRenamed, type UsersMerged } from '../../auth/lib/hooks/ownerRoot.js';
import { recordUrnRename } from './urnAlias.js';
import { renameOrganizationMemories, renameUserMemories } from './ownerRootRename.js';
import { mergeMemoryOwnerUrns } from './mergeMemoryOwnerUrns.js';

export async function coreOwnerRootRenamed(tx: Prisma.TransactionClient, fact: OwnerRootRenamed): Promise<void> {
  if (!isOrganizationRootRenamed(fact)) {
    await renameUserMemories(tx, fact.owner.id, fact.oldRoot, fact.newRoot);
    return;
  }
  // #1079 — record the org's OWN alias before cascading. Organization
  // is the one renameable entity with no `legacy_urn` column (it was
  // outside the #697 migration), so until the alias map it had no
  // aliasing at all: an org rename made every published URN in the
  // tenancy unresolvable, its own included.
  await recordUrnRename(tx, {
    entityType: 'ORGANIZATION',
    entityId: fact.owner.id,
    oldUrn: fact.oldRoot,
    newUrn: fact.newRoot,
    createdBy: fact.actor,
  });
  await renameOrganizationMemories(tx, fact.owner.id, fact.oldRoot, fact.newRoot, fact.actor);
}

export async function coreUsersMerged(tx: Prisma.TransactionClient, fact: UsersMerged): Promise<void> {
  fact.memoryRemap = await mergeMemoryOwnerUrns(tx, fact);
}
