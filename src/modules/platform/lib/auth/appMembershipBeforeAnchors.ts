import type { Prisma } from '../../../../generated/prisma/index.js';

/**
 * hadron-internal#299 / #300: whether `userId` holds a membership row in the App, read once on the primary connection the
 * caller passes.
 *
 * A person leaving an App directly (`removeAppMember` on oneself, `leaveApp`), with no instruction, is answered from
 * this read when they hold no row: there is nothing to remove. Both doors make that one decision here; a member takes the
 * door's member-removal transaction, which judges again. A join that commits before the read is seen and removed; one
 * that commits after it stays (the leave counts as having come first).
 */
export async function holdsAppMembership(
  db: Pick<Prisma.TransactionClient, 'appMember'>,
  appId: string,
  userId: string,
): Promise<boolean> {
  const row = await db.appMember.findUnique({ where: { appId_userId: { appId, userId } }, select: { appId: true } });
  return row !== null;
}
