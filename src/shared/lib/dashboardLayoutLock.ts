import type { Prisma } from '../../generated/prisma/index.js';

type LockTx = Pick<Prisma.TransactionClient, '$executeRaw'>;

/**
 * Take the per-user lock on a dashboard tile layout, for each user in one order, held until the transaction ends.
 *
 * Every path that adds or moves a user's tiles takes it: `setDashboardWidgets` (platform) replaces the whole layout
 * under it, so two saves of a previously-empty layout cannot both insert and leave a union; an account merge (auth)
 * takes it for both users before it moves the source's tiles, so a save cannot add tiles at positions the moved
 * tiles also hold (#6799). Erasing a person (`erasePersonMemberships`, platform) deletes tiles without it: a path
 * that only deletes cannot put two tiles at one position. It lives here because the merge sits below the module that
 * owns the dashboard tables.
 *
 * Take it before any row lock on `users`: a tile insert takes the user row FOR KEY SHARE after this lock, so a
 * transaction that held the user row FOR UPDATE first and then waited here could deadlock with it.
 */
export async function lockDashboardLayouts(tx: LockTx, userIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(userIds)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('dashboard_widgets'), hashtext(${id}))`;
  }
}
