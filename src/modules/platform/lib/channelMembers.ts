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
import { Prisma, type ChannelMember, type ChannelNotify } from '../../../generated/prisma/index.js';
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

/** #6382 open question 17 (recommended No, built fail-closed while Holger answers): a self-join met a removal by someone else. */
export class RemovedBySomeoneElseError extends Error {
  constructor() {
    super('CHANNEL_MEMBER_REMOVED');
    this.name = 'RemovedBySomeoneElseError';
  }
}

/**
 * Make `who` an active member of the Channel, or return their row when they already are. A row left by leaving or a
 * removal comes back with `removedAt` cleared and its read mark kept; `settings` apply to a new or returning row only.
 *
 * `selfJoin` (the person joining by themself): a row removed by someone else does not come back
 * ({@link RemovedBySomeoneElseError}); only a writer's add restores it. A row the person left themself does. The test
 * is part of the restoring write, so a removal that lands between the read and the write is honoured too.
 */
export async function ensureChannelMember(
  db: DbClient,
  head: ChannelHead,
  who: Participant,
  settings: { notify?: ChannelNotify; canPost: boolean; addedBy: string | null; selfJoin?: boolean },
): Promise<ChannelMember> {
  const where = participantWhere(head.channelId, who);
  const existing = await db.channelMember.findUnique({ where });
  if (existing && !existing.removedAt) return existing;
  if (existing) {
    const selfOnly: Prisma.ChannelMemberWhereInput = settings.selfJoin && who.userId
      ? { OR: [{ removedBy: null }, { removedBy: who.userId }] }
      : {};
    // Only the row that is still removed comes back: a concurrent return finds it already active and is the no-op.
    const { count } = await db.channelMember.updateMany({
      where: { id: existing.id, removedAt: { not: null }, ...selfOnly },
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
    const row = await db.channelMember.findUniqueOrThrow({ where: { id: existing.id } });
    // Nothing restored and the row is still removed: the self-join met someone else's removal.
    if (count === 0 && row.removedAt) throw new RemovedBySomeoneElseError();
    return row;
  }
  try {
    return await db.channelMember.create({
      data: {
        channelId: head.channelId,
        ...(who.userId ? { userId: who.userId } : { workerId: who.workerId! }),
        canPost: settings.canPost,
        ...(settings.notify ? { notify: settings.notify } : {}),
        lastSeenSeq: head.lastSeq,
        channelIncarnation: head.incarnation,
        addedBy: settings.addedBy,
      },
    });
  } catch (e) {
    // Two joins at once: the unique decides, and the second answers with the first's row.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return db.channelMember.findUniqueOrThrow({ where });
    }
    throw e;
  }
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
