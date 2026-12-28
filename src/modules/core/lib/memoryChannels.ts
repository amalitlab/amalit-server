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
import { LocProtectedError, locsOverlap, protectedHoldsRow, protectedLocsIn } from './protectedLoc.js';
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
 * The refusals for moving ONE source Channel into the target: its address (a target Channel or node there) and, into a
 * private target, the source's members (one answer for the whole source: every live source Channel goes to the same
 * target). Asked by the merge's preflight for every live source Channel, and again inside the transaction that moves it,
 * under both memories' structure keys.
 */
export async function refuseChannelInto(db: Reader, ch: MemoryChannel, ends: MergeEnds): Promise<void> {
  for (const entry of await protectedLocsIn(db, ends.target.id)) {
    if (locsOverlap(entry.loc, ch.loc)) throw channelAddressTakenError(ch, entry.loc, 'Channel');
  }
  const node = await db.node.findFirst({
    where: { memoryId: ends.target.id, ...atOrUnder(ch.loc) }, select: { loc: true }, orderBy: { loc: 'asc' },
  });
  if (node) throw channelAddressTakenError(ch, node.loc, 'node');
  if (ends.target.class === 'private') {
    const crowded = await coreNeeds.use('channelsOfMemory')().personMemberOtherThan(db, {
      memoryId: ends.sourceMemoryId, userId: ends.target.userId,
    });
    if (crowded) throw channelMembersNotAdmittedError(crowded);
  }
}

/**
 * The merge's Channel preflight, before anything commits (fail-fast; each Channel move and each page judges itself again
 * under its locks). Answers the live source Channels, whose addresses the node pages leave to the Channel phase.
 */
export async function refuseMergeChannelCollisions(db: Reader, ends: MergeEnds): Promise<readonly MemoryChannel[]> {
  const channels = await coreNeeds.use('channelsOfMemory')().live(db, ends.sourceMemoryId);
  for (const ch of channels) await refuseChannelInto(db, ch, ends);
  // A source node outside every source Channel that would land at a target Channel's address (live or tombstoned): the
  // page gate refuses it too, but only once earlier pages have committed.
  for (const entry of await protectedLocsIn(db, ends.target.id)) {
    const rows = await db.node.findMany({
      where: { memoryId: ends.sourceMemoryId, deletedAt: null, nodeType: { not: COMMENT_NODE_TYPE }, ...atOrUnder(entry.loc) },
      select: { loc: true },
      orderBy: { loc: 'asc' },
    });
    const hit = rows.find((r) => protectedHoldsRow(entry, r.loc, 'merge') && !inAny(channels, r.loc));
    if (hit) throw new LocProtectedError(hit.loc, entry, 'merge');
  }
  return channels;
}

/** Is `loc` at or under one of these Channels' addresses? */
export function inAny(channels: readonly Pick<MemoryChannel, 'loc'>[], loc: string): boolean {
  return channels.some((ch) => loc === ch.loc || loc.startsWith(`${ch.loc}:`));
}
