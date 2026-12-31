import type { Prisma } from '../../../../generated/prisma/index.js';

/**
 * hadron-internal#299 / #300: whether `userId` holds a membership row in the App, read once on the primary connection the
 * caller passes, before any authority anchor is taken.
 *
 * A person leaving an App directly (`removeAppMember` on oneself, `leaveApp`), with no instruction, whose leave would
 * remove nothing, answers as today without the exclusive anchors or a row lock. Both doors make that one decision here:
 * no row, today's answer at once; a row, today's locked path, which judges again under the anchors. The read is advisory:
 * a join that commits before it is seen and removed under the anchors; one that commits after it stays (the leave counts
 * as having come first).
 */
export async function holdsAppMembership(
  db: Pick<Prisma.TransactionClient, 'appMember'>,
  appId: string,
  userId: string,
): Promise<boolean> {
  const row = await db.appMember.findUnique({ where: { appId_userId: { appId, userId } }, select: { appId: true } });
  return row !== null;
}
