/**
 * leaveApp — spec 023-app-shape US2 (T028).
 *
 * Self-service AppMember delete for the currently-logged-in user.
 * Idempotent — succeeds whether or not the row exists.
 *
 * **Memory persistence (spec 008 FR-015):** the user's personal-class
 * Memory at (appId, userId) is NOT cascade-deleted. The Memory row is
 * retained as an orphan; if the user later re-joins the same App, it
 * re-attaches automatically. Memory cleanup is a separate lifecycle
 * concern, not a side-effect of leaving.
 *
 * **App lifecycle is intentionally NOT checked here.** Unlike joinApp
 * (which rejects writes into soft-deleted or soft-uninstalled Apps),
 * leaveApp is pure cleanup of the user-side state. A user can leave
 * an uninstalled or soft-deleted App without ceremony — denying that
 * would strand the user as a member of a dead App with no recourse.
 *
 * **Anchors (#1880 S2b).** Leaving can take away the last standing a
 * worker session credential rests on, so it ends that credential in the
 * same transaction, under the exclusive anchors `removeAppMember` takes.
 * They are advisory locks only: no liveness is judged through them.
 *
 * **No membership row (hadron-internal#300).** Only a person acting directly reaches this function (a worker's leave
 * goes through `removeAppMember`'s gate). A person who passes no instruction and holds no membership row is answered the
 * payload from that one read, on the primary: there is nothing to remove and no credential rests on it. A member, or a
 * person who passes an instruction, takes the transaction below, a deleted or uninstalled App included.
 */

import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { endCredentialsHolderMayNotHold } from '../../lib/workerSessionCredential.js';
import { holdsAppMembership } from '../../lib/auth/appMembershipBeforeAnchors.js';

export async function leaveApp(
  db: PrismaClient,
  args: { appId: string; userId: string },
  options: { instructed?: boolean } = {},
): Promise<{ appId: string; userId: string }> {
  if (!options.instructed && !(await holdsAppMembership(db, args.appId, args.userId))) {
    return { appId: args.appId, userId: args.userId };
  }
  // An App's owner never changes hands except in an account merge, so it is read before the anchors it decides.
  const app = await db.app.findUnique({ where: { id: args.appId }, select: { organizationId: true, ownerUserId: true } });
  await db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [
      { kind: 'app', id: args.appId }, { kind: 'user', id: args.userId },
      ...(app?.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app?.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ], 'exclusive');
    // `deleteMany` is idempotent: returns `{ count: 0 }` when no row
    // matches, no exception.
    const { count } = await tx.appMember.deleteMany({
      where: { appId: args.appId, userId: args.userId },
    });
    if (count > 0) await endCredentialsHolderMayNotHold(tx, args.userId, { appId: args.appId });
  }, { isolationLevel: 'ReadCommitted' }); // Whatever the database defaults to: it must see what committed while it waited.
  return { appId: args.appId, userId: args.userId };
}
