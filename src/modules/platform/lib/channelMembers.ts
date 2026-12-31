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
import { GraphQLError } from 'graphql';
import type { ChannelMember, ChannelNotify, Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { isClient, type DbClient } from '../../../shared/integrations/db/dbClient.js';
import { prismaRuntime } from '../../../shared/integrations/db/prismaRuntime.js';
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
 * Coming back after a removal: anyone whose row was removed may come back, by themself or by a writer's add, whoever
 * removed them. Blocking a person from a Channel is not built, so a removal is no sanction, and no caller may treat it as
 * one. A block would belong in the restoring write below, so a removal racing the return is judged in the same statement.
 *
 * A join or add answers with the row as one read found it, and not every such read is protected. What each covers:
 * - A row the first read of an attempt finds active is the answer as read. A removal that lands after that is not seen.
 * - A row this call creates is read back after the insert. The doors pass their transaction client, so no other writer
 *   sees the new row before the commit. On a full client a removal could land between the two; that read is not checked.
 * - A restored row is read back in the transaction of the restoring write (the caller's own, when `db` is a transaction
 *   client). After a write that restored it, a removal still sees the removed row until that transaction commits, so it
 *   ends nothing. A write that matched nothing means another writer got to the row first, and that writer's row is the
 *   answer only when this read finds it active.
 * - A first join or add that loses the insert to a row another write just made reads that row on the next attempt, and
 *   restores it if it was ended.
 *
 * There are two attempts, then the retryable `CHANNEL_MEMBER_RESTORE_RACE`. The expected cause is a row found removed
 * again after a restore that was not ours. The same code also answers when both attempts lose the insert and then find
 * no row, which takes the row being deleted outright in between: that is not a restore race, so the message describes it
 * only loosely.
 *
 * A pause survives the return (#9212, cor:dmo:090:00, Proposed: leaving and joining again doesn't end a pause made by
 * someone else): the restoring write leaves `active` and the record of who paused as they are, so a member paused and
 * then removed, or one who left, comes back paused. Only `updateChannelMember` ends a pause, under its rule. The database
 * holds the same rule for every writer of a return (`channel-member-pause-invariants.sql`), and brings a row only a read
 * mark made back active: that row's `active = false` is not a pause.
 */
export async function ensureChannelMember(
  db: DbClient,
  head: ChannelHead,
  who: Participant,
  settings: { notify?: ChannelNotify; canPost: boolean; addedBy: string | null },
): Promise<ChannelMember> {
  const where = participantWhere(head.channelId, who);
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await db.channelMember.findUnique({ where });
    if (!existing) {
      const made = await createMember(db, head, who, settings);
      if (made) return made;
      continue; // another write made the row first: look at it as it stands, and restore it if it was ended
    }
    if (!existing.removedAt) return existing;
    const answer = await restore(db, existing, head, settings);
    if (answer) return answer;
  }
  throw new GraphQLError('The membership changed while it was being restored. Try again.', {
    extensions: { code: 'CHANNEL_MEMBER_RESTORE_RACE', retryable: true },
  });
}

/** The restoring write and the read of its row, in one transaction when the client can open one. Null: the row is removed. */
async function restore(
  db: DbClient,
  existing: ChannelMember,
  head: ChannelHead,
  settings: { notify?: ChannelNotify; canPost: boolean; addedBy: string | null },
): Promise<ChannelMember | null> {
  const run = async (client: DbClient): Promise<ChannelMember | null> => {
    // Only the row that is still removed comes back: a concurrent return finds it already active and keeps what it set.
    await client.channelMember.updateMany({
      where: { id: existing.id, removedAt: { not: null } },
      data: {
        removedAt: null,
        removedBy: null,
        canPost: settings.canPost,
        ...(settings.notify ? { notify: settings.notify } : {}),
        addedBy: settings.addedBy,
        // A row only a read mark made (never added, never read through) has no position of its own to keep, so an add starts it
        // at the head, as it does a new row; any other returning row keeps its mark.
        ...(!existing.addedBy && !existing.lastCheckedAt && !existing.lastRespondedAt && existing.lastSeenSeq < head.lastSeq
          ? { lastSeenSeq: head.lastSeq, channelIncarnation: head.incarnation } : {}),
      },
    });
    const row = await client.channelMember.findUnique({ where: { id: existing.id } });
    return row && !row.removedAt ? row : null;
  };
  return isClient(db) ? db.$transaction((tx) => run(tx)) : run(db);
}

/** Make the row for a first join or add. Null when another write made it first (the unique decides): the caller reads it again. */
async function createMember(
  db: DbClient,
  head: ChannelHead,
  who: Participant,
  settings: { notify?: ChannelNotify; canPost: boolean; addedBy: string | null },
): Promise<ChannelMember | null> {
  // #9401: the doors call this inside their transaction, under the host memory's structure key and its row FOR SHARE
  // (`addUnderHostLocks` in `resolvers.channelMembers.ts`). In a transaction a failed INSERT ends it, so the unique decides
  // with ON CONFLICT DO NOTHING instead of a caught P2002. The table's only unique keys are the id (generated, never given)
  // and the two participant pairs, so the only insert this skips is the participant's own row (#9414 BLIND F2).
  const { count } = await db.channelMember.createMany({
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
  if (count === 0) return null;
  return db.channelMember.findUniqueOrThrow({ where: participantWhere(head.channelId, who) });
}

/**
 * #9473 item 2: a membership write stamps the caller's id (`added_by`, `removed_by`, `paused_by`) on a row. Erasure holds the
 * caller's `users` row FOR UPDATE and rewrites every such stamp to the marker, so a write that lands after that sweep would keep an
 * erased id. The write therefore takes the caller's row FOR SHARE first, in its own transaction: it either waits for the
 * erasure (and then finds the row gone, and refuses) or it commits first and the sweep sees its stamp.
 *
 * `alsoKeyShare` is a second person the write names (an add's member): that row is taken FOR KEY SHARE, as #9414 did. The
 * two rows are locked in id order, so no two writers wait on each other across the pair; a person who is both takes one
 * FOR SHARE. Lock order against the other holders: after the host's structure key and before the memory row (an add), and before the
 * `channel_members` row (an update), as erasure and a transfer take the `users` row before either.
 */
export async function lockMembershipWriters(tx: Prisma.TransactionClient, callerId: string, alsoKeyShare?: string | null): Promise<void> {
  const other = alsoKeyShare && alsoKeyShare !== callerId ? alsoKeyShare : null;
  const ids = [callerId, ...(other ? [other] : [])].sort();
  for (const id of ids) {
    const rows = id === callerId
      ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${id} AND deleted_at IS NULL FOR SHARE`
      : await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${id} AND deleted_at IS NULL FOR KEY SHARE`;
    if (rows.length === 0) {
      if (id === callerId) throw new GraphQLError('Not authenticated.', { extensions: { code: 'UNAUTHENTICATED' } });
      throw new GraphQLError('No match for userRef.', { extensions: { code: 'USER_NOT_FOUND' } });
    }
  }
}

/**
 * #9487 / #9585: the bounds of a member write's transaction. `MEMBER_TX_TIMEOUT_MS` equals the merge's per-Channel transaction bound
 * (`BATCH_TX_OPTS`), so a write never outlives the act it waits for; `MEMBER_TX_MAX_WAIT_MS` bounds the wait for a pooled
 * connection. `MEMBER_LOCK_TIMEOUT_MS` bounds EACH lock wait inside the transaction: a write that waits longer answers the retryable
 * `CHANNEL_MEMBER_BUSY` (nothing written) and gives its connection back, instead of holding it to the transaction bound and surfacing
 * as an internal error (P2028). The add, the update and the end share these.
 */
export const MEMBER_TX_TIMEOUT_MS = 60_000;
export const MEMBER_TX_MAX_WAIT_MS = 15_000;
export const MEMBER_LOCK_TIMEOUT_MS = 5_000;

/** Bound every lock wait of this transaction (`SET LOCAL lock_timeout`); the first statement of a member write's transaction. */
export async function boundMemberLockWaits(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${MEMBER_LOCK_TIMEOUT_MS}ms`}, true)`;
}

/** Postgres's `lock_not_available`: a lock wait ran past `lock_timeout`. */
const LOCK_TIMEOUT_SQLSTATE = '55P03';

/**
 * The query engine's rendering of a Postgres error in the message of a model query it does not map (`tx.channelMember.update`
 * and the like raise `PrismaClientUnknownRequestError` with no code). Anchored on the engine's own struct form, so a phrase
 * elsewhere in a message (a title, a driver note) never matches.
 */
const ENGINE_LOCK_TIMEOUT = /\bPostgresError \{ code: "55P03"/;

/**
 * A lock wait that ran past `lock_timeout` (SQLSTATE 55P03). #9668 item 1: the SQLSTATE first, where the client puts it; the
 * text only as a guarded fallback. Probed against the installed client (6.19.2):
 *
 * - a raw statement (`$queryRaw`/`$executeRaw`) raises P2010 with the SQLSTATE in `meta.code`;
 * - a model query raises `PrismaClientUnknownRequestError` with no code, and the SQLSTATE only in the engine's text
 *   (`ENGINE_LOCK_TIMEOUT`), which is read on that class alone;
 * - a driver adapter (none is configured today) carries it on `meta.driverAdapterError.cause` as `code` or `originalCode`.
 *
 * Reads plain properties only and never serializes the error, so a circular or BigInt value in it cannot throw here and
 * mask the real error (the earlier `JSON.stringify` could).
 */
export function isLockTimeout(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const err = e as { code?: unknown; message?: unknown; meta?: { code?: unknown; driverAdapterError?: unknown } };
  if (err.code === LOCK_TIMEOUT_SQLSTATE || err.meta?.code === LOCK_TIMEOUT_SQLSTATE) return true;
  const cause = (err.meta?.driverAdapterError as { cause?: { code?: unknown; originalCode?: unknown } } | null | undefined)?.cause;
  if (cause?.code === LOCK_TIMEOUT_SQLSTATE || cause?.originalCode === LOCK_TIMEOUT_SQLSTATE) return true;
  return e instanceof prismaRuntime.PrismaClientUnknownRequestError && typeof err.message === 'string' && ENGINE_LOCK_TIMEOUT.test(err.message);
}

/**
 * The retryable refusal of a member write that waited past `MEMBER_LOCK_TIMEOUT_MS`; nothing was written. #9668 item 2: the
 * wording names no cause, since the holder may be another member write, and for a leave the Channel is not the cause. No
 * client matches this text (checked on 2026-12-31 in the portal, CLI, client, iOS, Android, docs and relay mains); they key
 * on the code.
 */
export function memberBusyError(): GraphQLError {
  return new GraphQLError('Another change was holding what this call needs, so nothing was written. Try again shortly.', {
    extensions: { code: 'CHANNEL_MEMBER_BUSY', retryable: true },
  });
}

/** Run a member write's transaction with bounded lock waits; a lock timeout answers `CHANNEL_MEMBER_BUSY`. */
export async function memberWriteTransaction<T>(db: PrismaClient, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  try {
    return await db.$transaction(async (tx) => {
      await boundMemberLockWaits(tx);
      return fn(tx);
    }, { timeout: MEMBER_TX_TIMEOUT_MS, maxWait: MEMBER_TX_MAX_WAIT_MS });
  } catch (e) {
    if (isLockTimeout(e)) throw memberBusyError();
    throw e;
  }
}

/** End a membership, keeping the row (and its read mark). False when there was no active row to end. A person's stamp is written under the caller's `users` lock (#9473). A long wait on a lock answers `CHANNEL_MEMBER_BUSY` (#9585). */
export async function endChannelMember(db: PrismaClient, memberId: string, removedBy: string | null): Promise<boolean> {
  return memberWriteTransaction(db, async (tx) => {
    if (removedBy) await lockMembershipWriters(tx, removedBy);
    const { count } = await tx.channelMember.updateMany({
      where: { id: memberId, removedAt: null },
      data: { removedAt: new Date(), removedBy },
    });
    return count === 1;
  });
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
