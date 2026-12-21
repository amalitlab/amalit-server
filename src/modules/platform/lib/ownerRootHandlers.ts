/**
 * The handlers `platform` registers for `auth`'s owner-root hooks (#6161): the Agents, the Apps, and the node URNs that
 * schedules, webhooks and poll bindings store. `core`'s handlers move the memories first, in the same transaction.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { isOrganizationRootRenamed, type OwnerRootRenamed, type UsersMerged } from '../../auth/lib/hooks/ownerRoot.js';
import { mergePlatformOwnerUrns } from './mergeOwnerNamespacedUrns.js';
import { renameOrganizationPlatformUrns } from './org/propagateOrgUrnRename.js';
import { renamePlatformOwnerUrns } from './ownerUrnRename.js';

export async function platformOwnerRootRenamed(tx: Prisma.TransactionClient, fact: OwnerRootRenamed): Promise<void> {
  if (!isOrganizationRootRenamed(fact)) {
    await renamePlatformOwnerUrns(tx, fact.owner.id, fact.oldRoot, fact.newRoot);
    return;
  }
  await renameOrganizationPlatformUrns(tx, fact.owner.id, fact.oldRoot, fact.newRoot, { createdBy: fact.actor });
}

export async function platformUsersMerged(tx: Prisma.TransactionClient, fact: UsersMerged): Promise<void> {
  if (!fact.memoryRemap) throw new Error('core merge handler did not provide memory remaps');
  await mergePlatformOwnerUrns(tx, fact, fact.memoryRemap);
}
