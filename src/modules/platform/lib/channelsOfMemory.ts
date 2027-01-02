/**
 * #8892 (#6382 slice C7a; QAFQ = a, D-2026-12-11-002 and -004): what becomes of a memory's Channels when `core` deletes,
 * merges, transfers or clones the memory. `platform` fills `core`'s slot `channelsOfMemory` with this record; the slot's
 * table in `core/needs.ts` says when each member is asked, under which locks, and what it may write.
 *
 * Every member answers or writes, and only `rehome` refuses: a chat moving to a memory of another App while it holds a
 * chatbot value of its own (#9980), judged there because that is the transaction that holds the chat's locks. The other
 * refusals (a Channel address taken in the target, a person member a private memory would not admit, and #9980's
 * fail-fast) are `core`'s, made from these answers.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import type { ChannelsOfMemory, MemoryChannel } from '../../core/needs.js';
import { mergeChatValuesOfOtherAppError, mergeCrossesApps } from '../../core/lib/mergeChatValuesRefusal.js';

type Reader = Prisma.TransactionClient | PrismaClient;

const CHANNEL_FIELDS = { id: true, loc: true, name: true } as const;

/**
 * `deleteMemory` (D-2026-12-11-002: a memory is deleted together with its Channels). `deleteChannel`'s own writes, for
 * every live Channel of the memory: the row tombstoned, an App's default link cleared. Answers the Channels' chat root
 * ids, which `core` tombstones itself (a node is `core`'s row). The path lock each one takes is the key a post takes
 * (`withChatRootLock`), so a post in flight finishes first and none lands after; `deleteChannel` takes it after the
 * structure key too.
 */
async function softDeleteAll(
  tx: Prisma.TransactionClient,
  { memoryId, actor, at }: { memoryId: string; actor: string | null; at: Date },
): Promise<readonly string[]> {
  const live = await tx.channel.findMany({
    where: { memoryId, deletedAt: null },
    select: { id: true, loc: true, chatRootNodeId: true },
    orderBy: { loc: 'asc' },
  });
  // Loaded when asked, not at composition: this file is filled at start, and a static import would load the lock
  // module before a test's `vi.mock` of `shared/lib/lockSet.js` can apply (checkoutEntrypoints.test.ts spies on it).
  const { lockPathForCreateUnder } = await import('../../core/lib/nodeSubtreeLock.js');
  for (const ch of live) {
    await lockPathForCreateUnder(tx, memoryId, `${ch.loc}:messages`, { owns: 'channel' });
    await tx.channel.update({ where: { id: ch.id }, data: { deletedAt: at, deletedBy: actor } });
    await tx.app.updateMany({ where: { defaultChannelId: ch.id }, data: { defaultChannelId: null } });
  }
  // #6332 A4 (acceptance 14): the values kept with the memory and the values of every chat of it go for good with them.
  // Loaded when asked, like the lock module above: a static import would put the store's graph (the GraphQL helpers and the
  // generated client) under the test setup's fill (coldImportGraph8004.test.ts) and ahead of a test's `vi.mock`.
  const { deleteChatbotValuesOfMemory } = await import('./chatbotValues/store.js');
  await deleteChatbotValuesOfMemory(tx, memoryId);
  return live.map((ch) => ch.chatRootNodeId);
}

async function live(db: Reader, memoryId: string): Promise<readonly MemoryChannel[]> {
  return db.channel.findMany({ where: { memoryId, deletedAt: null }, select: CHANNEL_FIELDS, orderBy: { loc: 'asc' } });
}

/**
 * D-2026-12-11-004: in a private memory the participants are its owner and Agents (their Workers) only. A person
 * member is a row with a `userId` that is not removed; `userId: null` (no owner) means every person member counts.
 */
async function personMemberOtherThan(
  db: Reader,
  { memoryId, userId, channelId }: { memoryId: string; userId: string | null; channelId?: string },
): Promise<MemoryChannel | null> {
  return db.channel.findFirst({
    where: {
      memoryId,
      ...(channelId ? { id: channelId } : {}),
      deletedAt: null,
      members: { some: { removedAt: null, userId: userId === null ? { not: null } : { not: userId } } },
    },
    select: CHANNEL_FIELDS,
    orderBy: { loc: 'asc' },
  });
}

/**
 * A merge moves the Channel row itself: same id, so its members, read state and register rows stay with it. #6332 A5
 * (QAOG): its chatbot values kept with the memory it leaves move with it, in this transaction, so the chat still reads
 * them and no row names the memory it left.
 *
 * #9980 (QATX = a; cor:cht:010:02): into a memory of another App (a memory with no App counts as another), a chat that
 * holds such a value is not moved: the move refuses `MERGE_CHAT_VALUES_OF_OTHER_APP`, and the transaction, the chat's
 * relocated subtree with it, rolls back. This is the authoritative check; `mergeMemories`' preflight is fail-fast only.
 * It runs under the locks a value write serializes with: the merge holds the chat's address locks and node rows (a turn
 * takes the chat's path lock, then refuses a chat that moved: `withChatRootLock`), and the value rows are locked here
 * `FOR UPDATE` before they are judged, so a value a turn committed first is seen, and a turn after the move saves nothing.
 */
async function rehome(
  tx: Prisma.TransactionClient,
  { channelId, toMemoryId, actor }: { channelId: string; toMemoryId: string; actor: string | null },
): Promise<void> {
  const [from] = await tx.$queryRaw<Array<{ memory_id: string }>>`SELECT memory_id FROM channels WHERE id = ${channelId} FOR UPDATE`;
  if (!from) throw new Error(`rehome: Channel ${channelId} is gone; nothing was moved`);
  // Loaded when asked, like the store in `softDeleteAll` (coldImportGraph8004.test.ts).
  const { moveChatbotValuesOfChat, lockChatValuesKeptWith, countChatsHoldingValues } = await import('./chatbotValues/store.js');
  // The merge holds both memory rows FOR SHARE, so neither App can change under this read.
  const apps = new Map((await tx.memory.findMany({ where: { id: { in: [from.memory_id, toMemoryId] } }, select: { id: true, appId: true } }))
    .map((m) => [m.id, m.appId]));
  // #10070: a memory with no row is a fault, never read as "no App". The throw rolls the chat's whole move back.
  const appOf = (memoryId: string): string | null => {
    const appId = apps.get(memoryId);
    if (appId === undefined) throw new Error(`rehome: memory ${memoryId} is gone; nothing was moved`);
    return appId;
  };
  if (from.memory_id !== toMemoryId && mergeCrossesApps(appOf(from.memory_id), appOf(toMemoryId))) {
    if ((await lockChatValuesKeptWith(tx, { channelId, memoryId: from.memory_id })) > 0) {
      throw mergeChatValuesOfOtherAppError(await countChatsHoldingValues(tx, from.memory_id));
    }
  }
  await tx.channel.update({ where: { id: channelId }, data: { memoryId: toMemoryId, updatedBy: actor } });
  await moveChatbotValuesOfChat(tx, { channelId, fromMemoryId: from.memory_id, toMemoryId });
}

/**
 * #9980: how many live Channels of the memory hold a chatbot value of their own (`channel.` or `channel.user.`) kept with
 * it: the rows a merge's `rehome` would move. A row of one of its chats kept with a third memory stays there, and is not
 * counted. A count only (acceptance 2: no value, name, chat id or App).
 */
async function chatsHoldingValues(db: Reader, memoryId: string): Promise<number> {
  // Loaded when asked, like the store in `softDeleteAll`; the store is the only door to the table (#6332 A1).
  const { countChatsHoldingValues } = await import('./chatbotValues/store.js');
  return countChatsHoldingValues(db, memoryId);
}

/**
 * A clone copies a live Channel's row for its copied chat root, with no members, no read state and no register rows
 * (plan Q10). Who may join or post in the copy is the join and post doors' to decide: QAHB = yes (a cloned chat is
 * read-only) is built with them, not here (Xabat, team chat #213343).
 */
async function copyForClone(
  tx: Prisma.TransactionClient,
  copy: { sourceMemoryId: string; targetMemoryId: string; rootIdMap: ReadonlyMap<string, string>; actor: string | null },
): Promise<number> {
  const rows = await tx.channel.findMany({ where: { memoryId: copy.sourceMemoryId, deletedAt: null }, orderBy: { loc: 'asc' } });
  const data = rows
    .filter((ch) => copy.rootIdMap.has(ch.chatRootNodeId))
    .map((ch) => ({
      id: generateId(),
      memoryId: copy.targetMemoryId,
      loc: ch.loc,
      name: ch.name,
      kind: ch.kind,
      description: ch.description,
      chatRootNodeId: copy.rootIdMap.get(ch.chatRootNodeId)!,
      lastSeq: ch.lastSeq,
      lastMessageAt: ch.lastMessageAt,
      createdBy: copy.actor,
    }));
  if (data.length > 0) await tx.channel.createMany({ data });
  return data.length;
}

export const platformChannelsOfMemory: ChannelsOfMemory = { softDeleteAll, live, personMemberOtherThan, rehome, chatsHoldingValues, copyForClone };
