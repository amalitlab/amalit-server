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
import { isAgentInstalledAndLicensed } from './appAgent.js';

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
      },
    });
    return db.channelMember.findUniqueOrThrow({ where: { id: existing.id } });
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
 * Plan 4.4 (Vera's finding 4): a Worker reached through a member row shows only while its Agent is installed and
 * licensed in the Worker's App, the check the App's installation readers make. One question per (App, Agent) pair.
 */
export function workerLicenceFilter(db: DbClient): (worker: { appId: string; agentId: string }) => Promise<boolean> {
  const answers = new Map<string, Promise<boolean>>();
  return (worker) => {
    const key = `${worker.appId}:${worker.agentId}`;
    let answer = answers.get(key);
    if (!answer) answers.set(key, (answer = isAgentInstalledAndLicensed(db, worker.appId, worker.agentId)));
    return answer;
  };
}
