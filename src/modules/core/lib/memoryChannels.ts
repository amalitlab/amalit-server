/**
 * #8892 (#6382 slice C7a; QAFQ = a): `core`'s refusals when a memory act carries Channels into another memory or class.
 * The Channel rows are `platform`'s, read through `core`'s slot `channelsOfMemory`; the Channel ADDRESSES are `core`'s own
 * protected-loc reader (`protectedLoc.ts`), as every node writer's gate reads them.
 *
 * - `CHANNEL_MEMBERS_NOT_ADMITTED`: a merge into a `private` memory, or a transfer into the `private` class, would carry a
 *   Channel with a person member other than that memory's owner (D-2026-12-11-004: in a private memory the participants
 *   are its owner and Agents only).
 * - `CHANNEL_ADDRESS_TAKEN`: a merge would move a source Channel to an address the target already uses: a target Channel
 *   (live or tombstoned; `(memory_id, loc)` is unique over both) at, above or under it, or a target node (live or
 *   tombstoned) at or under it. A merge never folds into or over a chat root (Vera's FIT 2 on #8892).
 * - `LOC_PROTECTED` (the gate's own error): a source node that would relocate or fold to a target Channel's address.
 */
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { coreNeeds, type MemoryChannel } from '../needs.js';
import { COMMENT_NODE_TYPE } from './comments/index.js';
import { LocProtectedError, locsOverlap, protectedLocsIn } from './protectedLoc.js';
import { escapePrismaLikePattern } from '../../../shared/integrations/db/likePattern.js';

type Reader = Prisma.TransactionClient | PrismaClient;

export const CHANNEL_MEMBERS_NOT_ADMITTED = 'CHANNEL_MEMBERS_NOT_ADMITTED';
export const CHANNEL_ADDRESS_TAKEN = 'CHANNEL_ADDRESS_TAKEN';

export function channelMembersNotAdmittedMessage(ch: MemoryChannel): string {
  return `Channel "${ch.name}" (${ch.loc}) has a person member other than the private memory's owner; ` +
    'a private memory admits only its owner and Agents. Remove those members first.';
}

export function channelMembersNotAdmittedError(ch: MemoryChannel): GraphQLError {
  return new GraphQLError(channelMembersNotAdmittedMessage(ch), {
    extensions: { code: CHANNEL_MEMBERS_NOT_ADMITTED, channelId: ch.id, loc: ch.loc },
  });
}

function channelAddressTakenError(ch: MemoryChannel, takenBy: string, what: 'Channel' | 'node'): GraphQLError {
  return new GraphQLError(
    `Channel "${ch.name}" (${ch.loc}) cannot move into the target: the target's ${what} at "${takenBy}" uses its address.`,
    { extensions: { code: CHANNEL_ADDRESS_TAKEN, channelId: ch.id, loc: ch.loc, takenLoc: takenBy } },
  );
}

/** `where` for the nodes at `loc` or under it: the prefix escaped (`findings:prisma-string-filters-are-unescaped-like`). */
export function atOrUnder(loc: string): Prisma.NodeWhereInput {
  return { OR: [{ loc }, { loc: { startsWith: `${escapePrismaLikePattern(loc)}:` } }] };
}

export interface MergeEnds {
  sourceMemoryId: string;
  target: { id: string; class: string; userId: string | null };
}

/**
 * The address refusal for moving ONE source Channel into the target: a target Channel (live or deleted) at, above or
 * under its address, or a target node (live or deleted) at or under it. Asked by the merge's preflight for every live
 * source Channel, and again inside the transaction that moves it, under both memories' structure keys.
 */
export async function refuseChannelAddress(db: Reader, ch: MemoryChannel, targetId: string): Promise<void> {
  for (const entry of await protectedLocsIn(db, targetId)) {
    if (locsOverlap(entry.loc, ch.loc)) throw channelAddressTakenError(ch, entry.loc, 'Channel');
  }
  const node = await db.node.findFirst({
    where: { memoryId: targetId, ...atOrUnder(ch.loc) }, select: { loc: true }, orderBy: { loc: 'asc' },
  });
  if (node) throw channelAddressTakenError(ch, node.loc, 'node');
}

/**
 * The members refusal (D-2026-12-11-004): into a `private` target, a source Channel with a person member other than the
 * target's owner. `channelId` narrows the question to one Channel (inside its move); without it, any live Channel of
 * the source (the preflight).
 */
export async function refuseChannelMembers(db: Reader, ends: MergeEnds, channelId?: string): Promise<void> {
  if (ends.target.class !== 'private') return;
  const crowded = await coreNeeds.use('channelsOfMemory')().personMemberOtherThan(db, {
    memoryId: ends.sourceMemoryId, userId: ends.target.userId, ...(channelId ? { channelId } : {}),
  });
  if (crowded) throw channelMembersNotAdmittedError(crowded);
}

/**
 * The merge's Channel preflight, before anything commits (fail-fast; each Channel move and each page judges itself again
 * under its locks). Answers the live source Channels, whose addresses the node pages leave to the Channel phase.
 */
export async function refuseMergeChannelCollisions(db: Reader, ends: MergeEnds): Promise<readonly MemoryChannel[]> {
  const channels = await coreNeeds.use('channelsOfMemory')().live(db, ends.sourceMemoryId);
  for (const ch of channels) await refuseChannelAddress(db, ch, ends.target.id);
  if (channels.length > 0) await refuseChannelMembers(db, ends);
  // A source node outside every source Channel that would land at or under a target Channel's address (live or
  // deleted; `protectedHoldsRow` for a merge is exactly "at or under"): the page gate refuses it too, but only once
  // earlier pages have committed.
  for (const entry of await protectedLocsIn(db, ends.target.id)) {
    const hit = await db.node.findFirst({
      where: {
        memoryId: ends.sourceMemoryId, deletedAt: null, nodeType: { not: COMMENT_NODE_TYPE },
        AND: [atOrUnder(entry.loc), ...channels.map((ch) => ({ NOT: atOrUnder(ch.loc) }))],
      },
      select: { loc: true },
      orderBy: { loc: 'asc' },
    });
    // #9191 (item 7): the query already says "at or under the address", which is all `protectedHoldsRow` asks for a `merge` (a dead
    // Channel keeps only its strict descendants for the cleanup ops, and a merge is not one), so a hit refuses with no second predicate.
    if (hit) throw new LocProtectedError(hit.loc, entry, 'merge');
  }
  return channels;
}

/** Is `loc` at or under one of these Channels' addresses? */
export function inAny(channels: readonly Pick<MemoryChannel, 'loc'>[], loc: string): boolean {
  return channels.some((ch) => loc === ch.loc || loc.startsWith(`${ch.loc}:`));
}
