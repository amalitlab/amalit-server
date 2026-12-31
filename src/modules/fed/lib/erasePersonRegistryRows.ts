/**
 * amalit-server#8923 (S2b) — what `fed` keeps about one account, removed in `auth`'s transaction. The user row is kept
 * and scrubbed, so no cascade from `users` ever fires. Database only and safe to run again; it does not look at the
 * settings, because a server that lost them still holds what it recorded. The registry is told nothing.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { deleteReceipt } from './receiptStore.js';

export async function erasePersonRegistryRows(
  tx: Prisma.TransactionClient, userId: string, principalId: string | null, identityId: string | null,
): Promise<{ linkedServers: string[]; hadReceipt: boolean }> {
  const targets = await tx.registryLinkTarget.findMany({ where: { userId }, select: { serverId: true }, orderBy: { serverId: 'asc' } });
  const hadReceipt = principalId !== null && (await tx.registryReceipt.count({ where: { principalId } })) > 0;

  // A claim not yet confirmed names the account by its identity id alone. An organization's claim is not the person's.
  const claims: Prisma.RegistryClaimWhereInput[] = [
    ...(principalId === null ? [] : [{ principalId }, { previousPrincipalId: principalId }]),
    ...(identityId === null ? [] : [{ identityId, kind: 'user' }]),
  ];
  // The claims go BEFORE the receipt (#9595): `reportRoot` stores a receipt and deletes the claim row in one transaction. This delete
  // locks the claim row, so a report either waits for it (its own claim delete then fails with P2025 and its receipt rolls back) or
  // has finished (its receipt is committed and the delete below finds it). Receipt first, a report between the two deletes left a
  // receipt for a deleted account under ReadCommitted.
  if (claims.length > 0) await tx.registryClaim.deleteMany({ where: { OR: claims } });
  if (principalId !== null) await deleteReceipt(tx, principalId);
  await tx.registryLinkTarget.deleteMany({ where: { userId } });
  await tx.registryRefusedLink.deleteMany({ where: { existingUserId: userId } });
  if (identityId !== null) await tx.registryPendingLink.deleteMany({ where: { identityId } });

  return { linkedServers: targets.map((t) => t.serverId), hadReceipt };
}
