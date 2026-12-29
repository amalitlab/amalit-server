/**
 * What an account's erasure and an account merge do to the person's Channel member rows (#8885, #6382 piece 2 slice C1;
 * review:user-fks-need-explicit-soft-delete-handling). Both soft-delete the User, so the foreign key's action never fires:
 * each says here what happens, and each is pinned by `channelMember8885.test.ts`.
 *
 * Q15 of the plan (account erasure, and a merge keeps the further mark) is Proposed, not Decided; this is the plan's
 * proposal, built as written, and changes with the ruling.
 */
import { Prisma } from '../../../generated/prisma/index.js';

/** Erasure: the person's memberships go with the account (a person who is gone keeps no standing in a Channel). */
export async function eraseChannelMembersOfUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.channelMember.deleteMany({ where: { userId } });
}

/**
 * Merge: the source's rows become the target's. Where both have a row for one Channel, the target's row stays with its own
 * settings and takes the further read mark (with the Channel incarnation that mark belongs to); a source who is a member
 * is not lost to a target who LEFT by themselves (the target is a member again, `removedAt` cleared); a target someone else
 * removed (`removedBy` names another person) stays removed, so a merge never undoes a moderator's act (security seat
 * AT50.2.1.3, P2). The source's row is then dropped; every other row moves as it is. Who added, removed or paused a member follows the
 * survivor through the merge's stamp list (`mergeUsers.ts`).
 *
 * #9212: a merge never ends a pause someone else made (security seat AT50.24.1.3, P2-1). A source row paused by anyone but the person
 * (either account; a pause with no record counts as someone else's) pauses the surviving row with the source's record, unless the
 * target's row is already paused by someone else, which keeps its own. A pause the person made of themself is their own setting, and
 * the target's row keeps its own settings.
 */
export async function mergeChannelMembersOfUsers(
  tx: Prisma.TransactionClient,
  sourceUserId: string,
  targetUserId: string,
): Promise<void> {
  // The target's own leave: removed with no remover named, or by themselves. Anyone else's removal is not the merge's to undo.
  const selfLeft = Prisma.sql`t.removed_at IS NOT NULL AND s.removed_at IS NULL AND (t.removed_by IS NULL OR t.removed_by = ${targetUserId})`;
  // #9212: a pause someone else made carries from the source to a target that has none of its own by someone else.
  const pausedByOther = (r: Prisma.Sql) =>
    Prisma.sql`(NOT ${r}.active AND (${r}.paused_by IS NULL OR ${r}.paused_by NOT IN (${sourceUserId}, ${targetUserId})))`;
  const carry = Prisma.sql`(${pausedByOther(Prisma.sql`s`)} AND NOT ${pausedByOther(Prisma.sql`t`)})`;
  await tx.$executeRaw`UPDATE channel_members t SET
      active = CASE WHEN ${carry} THEN false ELSE t.active END,
      paused_by = CASE WHEN ${carry} THEN s.paused_by ELSE t.paused_by END,
      paused_by_worker_id = CASE WHEN ${carry} THEN s.paused_by_worker_id ELSE t.paused_by_worker_id END,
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
