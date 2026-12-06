/** Core handlers for auth's owner-root facts (#6161). Core always runs first, in the caller's transaction. */
import type { Prisma } from '../../../generated/prisma/index.js';
import { isOrganizationRootRenamed, type OwnerRootRenamed, type UsersMerged } from '../../auth/lib/hooks/ownerRoot.js';
import { recordUrnRename } from './urnAlias.js';
import { renameOrganizationMemories, renameUserMemories } from './ownerRootRename6161.js';
import { mergeMemoryOwnerUrns } from './mergeMemoryOwnerUrns6161.js';

export async function coreOwnerRootRenamed(tx: Prisma.TransactionClient, fact: OwnerRootRenamed): Promise<void> {
  if (!isOrganizationRootRenamed(fact)) {
    await renameUserMemories(tx, fact.owner.id, fact.oldRoot, fact.newRoot);
    return;
  }
  await recordUrnRename(tx, { entityType: 'ORGANIZATION', entityId: fact.owner.id, oldUrn: fact.oldRoot, newUrn: fact.newRoot, createdBy: fact.actor });
  await renameOrganizationMemories(tx, fact.owner.id, fact.oldRoot, fact.newRoot, fact.actor);
}

export async function coreUsersMerged(tx: Prisma.TransactionClient, fact: UsersMerged): Promise<void> {
  fact.memoryRemap = await mergeMemoryOwnerUrns(tx, fact);
}
