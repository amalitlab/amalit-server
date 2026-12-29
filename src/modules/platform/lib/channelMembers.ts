/**
 * #8888 (#6382 piece 2, slice C4): the Channel member rows' writes. The gates are the doors' (`resolvers.channelMembers.ts`);
 * what lives here is what a row becomes. Plan: hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge
 * sections 5.2 and 7.
 *
 * - One row per participant per Channel (the two uniques of C1). A second join or add is a no-op that returns the row
 *   (two concurrent ones meet on the unique; the loser reads the winner's row).
 * - Leaving or removal keeps the row with `removedAt`, so the read mark survives; joining or adding again clears it.
 * - A new member's read mark starts at the Channel's head (#8887's rule for every act that adds a Worker, applied to
 *   people too, so a newcomer is not handed the whole history as unread).
 */
import type { ChannelMember, ChannelNotify, Prisma } from '../../../generated/prisma/index.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';
import { getMemoryEncryptionInfo, SessionExpiredError } from '../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../core/lib/sessionKeyCache.js';
import { translateSessionExpired } from './channels.js';
import { unlicensedDerivedWorkerIds } from './workerLicenceVisibility.js';

export type Participant = { userId: string; workerId?: never } | { workerId: string; userId?: never };

export interface ChannelHead {
  channelId: string;
  lastSeq: number;
  incarnation: number;
}

function participantWhere(channelId: string, who: Participant): Prisma.ChannelMemberWhereUniqueInput {
  return who.userId
    ? { channelId_userId: { channelId, userId: who.userId } }
    : { channelId_workerId: { channelId, workerId: who.workerId! } };
}

/**
 * Make `who` an active member of the Channel, or return their row when they already are. A row left by leaving or a
 * removal comes back with `removedAt` cleared and its read mark kept; `settings` apply to a new or returning row only.
 *
 * Coming back after a removal (QAMC = no, Holger 2026-12-28, amalit-server#9244): anyone whose row was removed may come
 * back, by themself or by a writer's add, whoever removed them. DEFERRED, not a bug: Holger will rule on how a person is
 * blocked; a block belongs in the restoring write below, so a removal racing the return is judged in the same statement.
 *
 * #9401: the doors call this inside their transaction, under the host memory's structure key and its row FOR SHARE
 * (`addUnderHostLocks` in `resolvers.channelMembers.ts`), so a new row is never written between a merge's or a transfer's
 * member recheck and its move. In a transaction a failed INSERT ends it, so a second add of the same participant is an
 * INSERT that does nothing on the unique (ON CONFLICT DO NOTHING), then a read of the row that is there.
 */
export async function ensureChannelMember(
  db: DbClient,
  head: ChannelHead,
  who: Participant,
  settings: { notify?: ChannelNotify; canPost: boolean; addedBy: string | null },
): Promise<ChannelMember> {
  const where = participantWhere(head.channelId, who);
  const existing = await db.channelMember.findUnique({ where });
  if (existing && !existing.removedAt) return existing;
  if (existing) {
    // Only the row that is still removed comes back: a concurrent return finds it already active and is the no-op.
    await db.channelMember.updateMany({
      where: { id: existing.id, removedAt: { not: null } },
      data: {
        removedAt: null,
        removedBy: null,
        active: true,
        canPost: settings.canPost,
        ...(settings.notify ? { notify: settings.notify } : {}),
        addedBy: settings.addedBy,
        // #8887: a row only a read mark made (never added, never read through) has no position of its own to keep, so an add starts it
        // at the head, as it does a new row; any other returning row keeps its mark.
        ...(!existing.addedBy && !existing.lastCheckedAt && !existing.lastRespondedAt && existing.lastSeenSeq < head.lastSeq
          ? { lastSeenSeq: head.lastSeq, channelIncarnation: head.incarnation } : {}),
      },
    });
    return db.channelMember.findUniqueOrThrow({ where: { id: existing.id } });
  }
  // Two joins at once: the unique decides, and the second answers with the first's row. The table's only unique keys are the
  // id (generated here, never given) and the two participant pairs, so the only insert this skips is the participant's own
  // row, which the read below then finds (BLIND F2).
  await db.channelMember.createMany({
    data: [{
      channelId: head.channelId,
      ...(who.userId ? { userId: who.userId } : { workerId: who.workerId! }),
      canPost: settings.canPost,
      ...(settings.notify ? { notify: settings.notify } : {}),
      lastSeenSeq: head.lastSeq,
      channelIncarnation: head.incarnation,
      addedBy: settings.addedBy,
    }],
    skipDuplicates: true,
  });
  return db.channelMember.findUniqueOrThrow({ where });
}

/** End a membership, keeping the row (and its read mark). False when there was no active row to end. */
export async function endChannelMember(db: DbClient, memberId: string, removedBy: string | null): Promise<boolean> {
  const { count } = await db.channelMember.updateMany({
    where: { id: memberId, removedAt: null },
    data: { removedAt: new Date(), removedBy },
  });
  return count === 1;
}

/**
 * #8888 item 4: a closed encrypted host memory refuses a membership read or write exactly as any other read of the
 * Channel does (`SESSION_EXPIRED`, `translateSessionExpired`).
 */
export async function requireHostMemoryOpen(db: DbClient, memoryId: string): Promise<void> {
  if (await hostMemoryOpen(db, memoryId)) return;
  translateSessionExpired(memoryId, () => {
    throw new SessionExpiredError(memoryId);
  });
}

export async function hostMemoryOpen(db: DbClient, memoryId: string): Promise<boolean> {
  const enc = await getMemoryEncryptionInfo(db, memoryId);
  return !enc.isEncrypted || !!sessionKeyCache.getByMemoryId(memoryId);
}

/**
 * Plan 4.4 (Vera's finding 4): a Worker reached through a member row passes the one licence predicate every Worker door
 * applies (`workerLicenceVisibility.ts`, #8878): an unlicensed derived Worker is hidden from an ordinary reader. True
 * when the Worker may be shown. One question per App.
 */
export function workerLicenceFilter(db: DbClient): (worker: { id: string; appId: string }) => Promise<boolean> {
  const hidden = new Map<string, Promise<Set<string>>>();
  return async (worker) => {
    let set = hidden.get(worker.appId);
    if (!set) hidden.set(worker.appId, (set = unlicensedDerivedWorkerIds(db, worker.appId)));
    return !(await set).has(worker.id);
  };
}
