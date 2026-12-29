/**
 * amalit-server#8923 (S2b) — was the account never connected to another server (QAMJ "unlinked")? All three: its
 * receipt is held by THIS server, it never asked a link to another, and no link is in progress for its id. No receipt
 * answers no (fail closed), and so does a server with no settings, which cannot tell that a receipt is its own.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';

async function unlinked(client: Prisma.TransactionClient | PrismaClient, userId: string, identityId: string): Promise<boolean> {
  const here = activeRegistryConfig()?.serverId;
  const user = await client.user.findUnique({ where: { id: userId }, select: { principalId: true } });
  if (!here || !user?.principalId) return false;
  const receipt = await client.registryReceipt.findUnique({ where: { principalId: user.principalId }, select: { holderServer: true } });
  if (receipt?.holderServer !== here) return false;
  if ((await client.registryLinkTarget.count({ where: { userId } })) > 0) return false;
  return (await client.registryPendingLink.count({ where: { identityId } })) === 0;
}

/**
 * Asked on the caller's transaction and again on a second connection: a SERIALIZABLE merge keeps the snapshot it took
 * before it waited for its locks, so a link asked for during that wait shows only on the fresh read.
 */
export async function registrySourceUnlinked(tx: Prisma.TransactionClient, userId: string, identityId: string): Promise<boolean> {
  if (!(await unlinked(tx, userId, identityId))) return false;
  // Loaded on use: `fed`'s fill is the first import of every script and loads no client (#8004).
  const { db } = await import('../../../shared/integrations/db/client.js');
  return unlinked(db, userId, identityId);
}
