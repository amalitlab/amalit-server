/**
 * amalit-server#8923 (S2b) — what `fed` keeps about one account, removed in `auth`'s transaction. The user row is kept
 * and scrubbed, so no cascade from `users` ever fires. Database only and safe to run again; it does not look at the
 * settings, because a server that lost them still holds what it recorded. The registry is told nothing. The one thing
 * kept is the name of an account this server held (#8938).
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { recordGoneName } from './goneNames.js';
import { deleteReceipt } from './receiptStore.js';

export async function erasePersonRegistryRows(
  tx: Prisma.TransactionClient, userId: string, principalId: string | null, identityId: string | null,
): Promise<{ linkedServers: string[]; hadReceipt: boolean }> {
  const targets = await tx.registryLinkTarget.findMany({ where: { userId }, select: { serverId: true }, orderBy: { serverId: 'asc' } });
  const receipt = principalId === null ? null : await tx.registryReceipt.findUnique({
    where: { principalId }, select: { receipt: true, hops: true, holderServer: true, principal: { select: { name: true } } },
  });
  const hadReceipt = receipt !== null;

  // #8938: before the receipt goes, the last record that this server held the name.
  if (receipt) await recordGoneName(tx, receipt);
  if (principalId !== null) await deleteReceipt(tx, principalId);
  // A claim not yet confirmed names the account by its identity id alone. An organization's claim is not the person's.
  const claims: Prisma.RegistryClaimWhereInput[] = [
    ...(principalId === null ? [] : [{ principalId }, { previousPrincipalId: principalId }]),
    ...(identityId === null ? [] : [{ identityId, kind: 'user' }]),
  ];
  if (claims.length > 0) await tx.registryClaim.deleteMany({ where: { OR: claims } });
  await tx.registryLinkTarget.deleteMany({ where: { userId } });
  await tx.registryRefusedLink.deleteMany({ where: { existingUserId: userId } });
  if (identityId !== null) await tx.registryPendingLink.deleteMany({ where: { identityId } });

  return { linkedServers: targets.map((t) => t.serverId), hadReceipt };
}
