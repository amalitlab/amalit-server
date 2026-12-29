/**
 * What an account's erasure and an account merge do to the person's Channel member rows (#8885, #6382 piece 2 slice C1;
 * review:user-fks-need-explicit-soft-delete-handling). Both soft-delete the User, so the foreign key's action never fires:
 * each says here what happens, and each is pinned by `channelMember8885.test.ts`.
 *
 * Q15 of the plan (account erasure, and a merge keeps the further mark) is Proposed, not Decided; this is the plan's
 * proposal, built as written, and changes with the ruling.
 */
import { Prisma } from '../../../generated/prisma/index.js';

/**
 * amalit-server#9182: the one fixed marker that replaces an erased person in `added_by` and `removed_by` on other people's
 * Channel member rows (Holger, QAMV tombstone, QANA A; the text is final, QANG). It is the same for everyone and is no user
 * id: the trace that someone acted stays, who does not. Spec: hrn:node:hadronmemory.com:specs:cor:dmo:090:00.
 *
 * It cannot collide with a person: user ids are always generated (`generateId`, cuid-shaped), never chosen by a client, so none
 * is the word `erased`. The columns are plain text with no foreign key, and have no index: the two updates below scan
 * `channel_members` once each per account erasure, which is accepted because an erasure is rare and runs in the erasure's
 * own transaction (`deleteUser.ts`, `erasePersonMemberships`).
 */
export const CHANNEL_MEMBER_ERASED_MARKER = 'erased';

/**
 * Erasure: the person's memberships go with the account (a person who is gone keeps no standing in a Channel), and every
 * other row's `added_by` / `removed_by` that names them takes the marker (#9182). Both columns are plain text with no foreign
 * key, so the marker needs no migration. Running it again changes nothing.
 */
export async function eraseChannelMembersOfUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.channelMember.deleteMany({ where: { userId } });
  await tx.channelMember.updateMany({ where: { addedBy: userId }, data: { addedBy: CHANNEL_MEMBER_ERASED_MARKER } });
  await tx.channelMember.updateMany({ where: { removedBy: userId }, data: { removedBy: CHANNEL_MEMBER_ERASED_MARKER } });
}

/**
 * Merge: the source's rows become the target's. Where both have a row for one Channel, the target's row stays with its own
 * settings and takes the further read mark (with the Channel incarnation that mark belongs to); a source who is a member
 * is not lost to a target who LEFT by themselves (the target is a member again, `removedAt` cleared); a target someone else
 * removed (`removedBy` names another person) stays removed, so a merge never undoes a moderator's act (security seat
 * AT50.2.1.3, P2). The source's row is then dropped; every other row moves as it is. Who added or removed a member follows the survivor through the merge's stamp
 * list (`mergeUsers.ts`).
 */
export async function mergeChannelMembersOfUsers(
  tx: Prisma.TransactionClient,
  sourceUserId: string,
  targetUserId: string,
): Promise<void> {
  // The target's own leave: removed with no remover named, or by themselves. Anyone else's removal is not the merge's to undo.
  const selfLeft = Prisma.sql`t.removed_at IS NOT NULL AND s.removed_at IS NULL AND (t.removed_by IS NULL OR t.removed_by = ${targetUserId})`;
  await tx.$executeRaw`UPDATE channel_members t SET
      last_seen_seq = GREATEST(t.last_seen_seq, s.last_seen_seq),
      channel_incarnation = CASE WHEN s.last_seen_seq > t.last_seen_seq THEN s.channel_incarnation ELSE t.channel_incarnation END,
      removed_at = CASE WHEN ${selfLeft} THEN NULL ELSE t.removed_at END,
      removed_by = CASE WHEN ${selfLeft} THEN NULL ELSE t.removed_by END,
      updated_at = (now() AT TIME ZONE 'UTC')
    FROM channel_members s
    WHERE t.user_id = ${targetUserId} AND s.user_id = ${sourceUserId} AND t.channel_id = s.channel_id`;
  await tx.$executeRaw`DELETE FROM channel_members s USING channel_members t
    WHERE s.user_id = ${sourceUserId} AND t.user_id = ${targetUserId} AND s.channel_id = t.channel_id`;
  await tx.$executeRaw`UPDATE channel_members SET user_id = ${targetUserId}, updated_at = (now() AT TIME ZONE 'UTC')
    WHERE user_id = ${sourceUserId}`;
}
