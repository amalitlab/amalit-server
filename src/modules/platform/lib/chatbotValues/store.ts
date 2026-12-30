/**
 * amalit-server#6332 Slice A: the only door to the chatbot's saved values (`chatbot_values`). Every read in production code
 * goes through {@link readChatbotValues}, whose rows are decided by `access.ts` alone; the writes (A2), the deletes (A4) and
 * the merge (A5) join this file. No other production file names the table or its Prisma delegate
 * (`chatbotValueOnlyDoor6332.test.ts`).
 */
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { chatbotValueReadFilter, type ChatbotValuePlace, type ChatbotValueReader, type ChatbotValueTurn } from './access.js';
import { activeItemKey, CHATBOT_VALUE_LIMITS, newItemKey, type ValueStore } from './fields.js';
import { appendLogEntries, emptyLog, parseLogValue } from './logValue.js';

type Reader = Prisma.TransactionClient | PrismaClient;

/** The columns a reader gets back. The writer and provenance columns are not part of what a value says. */
export const CHATBOT_VALUE_READ_SELECT = {
  id: true,
  appId: true,
  scope: true,
  taskId: true,
  channelId: true,
  memoryId: true,
  userId: true,
  key: true,
  itemKey: true,
  shape: true,
  shared: true,
  value: true,
  isEncrypted: true,
  updatedAt: true,
} as const satisfies Prisma.ChatbotValueSelect;

export type ChatbotValueRow = Prisma.ChatbotValueGetPayload<{ select: typeof CHATBOT_VALUE_READ_SELECT }>;

/**
 * The values `reader` may read, narrowed by `narrowing` (a key, a place). The narrowing is ANDed with the access filter and
 * can only remove rows, never add one. A caller reader's own context client is used for its gate's queries; `db` reads the
 * rows.
 */
export async function readChatbotValues(
  db: Reader,
  reader: ChatbotValueReader,
  narrowing: Prisma.ChatbotValueWhereInput = {},
): Promise<ChatbotValueRow[]> {
  const access = await chatbotValueReadFilter(reader);
  return db.chatbotValue.findMany({
    where: { AND: [access, narrowing] },
    select: CHATBOT_VALUE_READ_SELECT,
    orderBy: [{ key: 'asc' }, { itemKey: 'asc' }, { id: 'asc' }],
  });
}

/** How a value kept with an encrypted memory is sealed and opened (the node-style envelope under the memory's key). */
export interface ChatbotValueSealing {
  seal(value: unknown): Prisma.InputJsonValue;
  open(stored: unknown): unknown;
}

/**
 * The sealing of `memoryId`'s values, under the memory row `FOR SHARE` (so `encryptMemory` cannot flip the flag between
 * this read and the commit): null when the memory is not encrypted, `'locked'` when it is and its key is not open.
 * A memory that is gone answers `'locked'`, so nothing is saved for it.
 */
export async function chatbotValueSealingOf(
  tx: Prisma.TransactionClient,
  memoryId: string,
  sealingFor: (memoryId: string) => ChatbotValueSealing | 'locked',
): Promise<ChatbotValueSealing | 'locked' | null> {
  const rows = await tx.$queryRaw<Array<{ is_encrypted: boolean }>>`
    SELECT is_encrypted FROM memories WHERE id = ${memoryId} AND deleted_at IS NULL FOR SHARE`;
  if (rows.length === 0) return 'locked';
  return rows[0].is_encrypted ? sealingFor(memoryId) : null;
}

/** One value a turn saves, at a place `access.ts` derived (`chatbotValueTurnPlace`). */
export interface ChatbotValueTurnWrite {
  place: ChatbotValuePlace;
  key: string;
  store: ValueStore;
  /** A list's item: a key from the shown list, `'new'`, or null for the chat's active item (`channel.active_<key>`). */
  item: string | null;
  value: unknown;
  /** The chat the turn runs in: its Channel, and the memory its own values are kept with (null: the App's shared memory). */
  chat: { channelId: string; keptMemoryId: string | null };
  writer: { agentId: string | null; workerId: string | null; userId: string | null };
}

export type ChatbotValueTurnWriteResult =
  | { saved: true }
  | { refused: 'SHAPE_OR_SETTING_CONFLICT' | 'OVER_LIMIT' | 'INVENTED_ITEM_KEY' | 'MEMORY_LOCKED' };

const SHAPE_OF: Record<ValueStore, 'SINGLE' | 'LOG' | 'LIST_ITEM'> = { single: 'SINGLE', log: 'LOG', list: 'LIST_ITEM' };

/** The name a value has in its place, every person and item of it: the unit of "one shape and one setting per name". */
function nameWhere(place: ChatbotValuePlace, key: string): Prisma.ChatbotValueWhereInput {
  return {
    appId: place.appId, scope: place.scope, taskId: place.taskId, channelId: place.channelId, memoryId: place.memoryId, key,
    userId: place.userId === null ? null : { not: null },
  };
}

function exactWhere(place: ChatbotValuePlace, key: string, itemKey: string | null): Prisma.ChatbotValueWhereInput {
  return {
    appId: place.appId, scope: place.scope, taskId: place.taskId, channelId: place.channelId, memoryId: place.memoryId,
    userId: place.userId, key, itemKey,
  };
}

/** The lock that serializes every write of one name in one place: the shape check, a list's count, a log's append. */
function lockNameOf(place: ChatbotValuePlace, key: string): string {
  return ['chatbot-value', place.appId, place.scope, place.taskId, place.channelId, place.memoryId, place.userId === null ? '-' : 'u', key]
    .map(p => p ?? '')
    .join('|');
}

async function lockName(tx: Prisma.TransactionClient, place: ChatbotValuePlace, key: string): Promise<void> {
  const name = lockNameOf(place, key);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
}

/**
 * The note of the item a list is talking about, kept with the chat (item 7): `channel.active_<key>` for a channel list, as
 * the spec names it. A person's list keeps it as that person's own note, with the list's share setting, so one person's turn
 * never moves another's (BLIND F7 on #9482); an App or task list keeps it under `active-app_<key>` or `active-task_<key>`,
 * which no field key can spell (a key starts with a letter or digit), so `app.items` and `channel.items` never share one.
 * Null when the note's key would break the key rules: then the item must be named.
 */
function activeNoteOf(write: Pick<ChatbotValueTurnWrite, 'place' | 'key' | 'chat'>): { place: ChatbotValuePlace; key: string } | null {
  const { place } = write;
  const key = activeItemKey(place.scope === 'CHANNEL' ? write.key : `${place.scope === 'APP' ? 'app' : 'task'}_${write.key}`);
  if (!key) return null;
  return {
    key: place.scope === 'CHANNEL' ? key : key.replace(/^active_/, 'active-'),
    place: {
      appId: place.appId, scope: 'CHANNEL', taskId: null, channelId: write.chat.channelId, memoryId: write.chat.keptMemoryId,
      userId: place.userId, shared: place.userId === null ? null : place.shared,
    },
  };
}

/** The locks one write takes, for the caller that takes every lock of a turn first, in one order. */
export function chatbotValueLockNames(write: Pick<ChatbotValueTurnWrite, 'place' | 'key' | 'chat' | 'store'>): string[] {
  const names = [lockNameOf(write.place, write.key)];
  const note = write.store === 'list' ? activeNoteOf(write) : null;
  if (note) names.push(lockNameOf(note.place, note.key));
  return names;
}

/**
 * Take every lock of a turn's writes at once, sorted, before any write: two turns saving `app.a` then `app.b` and `app.b`
 * then `app.a` would otherwise each hold one and wait for the other (BLIND F3 on #9482). A write's own lock is then one it
 * already holds, and the memory row it takes `FOR SHARE` is still the last lock.
 */
export async function lockChatbotValueNames(tx: Prisma.TransactionClient, names: Iterable<string>): Promise<void> {
  for (const name of [...new Set(names)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
  }
}

/**
 * Save one value of a turn, in the caller's transaction (the assistant message's, so the value and the message commit
 * together). A single value is replaced, a list item replaced or added, a log appended (`logValue.ts`). Answers why it was
 * not saved instead of throwing: a turn never fails over a value (item 6). `sealingFor` opens the memory's key.
 */
export async function saveChatbotValueInTurn(
  tx: Prisma.TransactionClient,
  write: ChatbotValueTurnWrite,
  sealingFor: (memoryId: string) => ChatbotValueSealing | 'locked',
): Promise<ChatbotValueTurnWriteResult> {
  const { place, key } = write;
  const shape = SHAPE_OF[write.store];
  await lockName(tx, place, key);
  // The memory row is the last lock taken, so a racing `encryptMemory` either commits first (and this sees the flag) or
  // waits for this commit (and A4's pass seals what it finds).
  const sealing = place.memoryId === null ? null : await chatbotValueSealingOf(tx, place.memoryId, sealingFor);
  if (sealing === 'locked') return { refused: 'MEMORY_LOCKED' };
  const stored = (v: unknown): Prisma.InputJsonValue => (sealing ? sealing.seal(v) : v as Prisma.InputJsonValue);
  const plain = (row: { value: unknown; isEncrypted: boolean }): unknown => (row.isEncrypted && sealing ? sealing.open(row.value) : row.value);

  // One shape and one setting per name (item 7, Proposed): the first stays, a different declaration saves nothing.
  const clash = await tx.chatbotValue.findFirst({
    where: { AND: [nameWhere(place, key), { OR: [{ shape: { not: shape } }, ...(place.shared === null ? [] : [{ shared: { not: place.shared } }])] }] },
    select: { id: true },
  });
  if (clash) return { refused: 'SHAPE_OR_SETTING_CONFLICT' };

  const columns = {
    shared: place.shared,
    isEncrypted: sealing !== null,
    writtenByKind: 'AGENT' as const,
    writtenByAgentId: write.writer.agentId,
    writtenByWorkerId: write.writer.workerId,
    sourceChannelId: write.chat.channelId,
    updatedBy: write.writer.userId,
  };
  const create = (itemKey: string | null, value: Prisma.InputJsonValue, logNextSeq: number | null) => tx.chatbotValue.create({
    data: {
      appId: place.appId, scope: place.scope, taskId: place.taskId, channelId: place.channelId, memoryId: place.memoryId,
      userId: place.userId, key, itemKey, shape, value, logNextSeq, ...columns, createdBy: write.writer.userId,
    },
    select: { id: true },
  });

  if (shape === 'SINGLE') {
    const row = await tx.chatbotValue.findFirst({ where: exactWhere(place, key, null), select: { id: true } });
    if (row) await tx.chatbotValue.update({ where: { id: row.id }, data: { value: stored(write.value), ...columns } });
    else await create(null, stored(write.value), null);
    return { saved: true };
  }

  if (shape === 'LOG') {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM chatbot_values
       WHERE app_id = ${place.appId} AND scope = ${place.scope}::"ChatbotValueScope" AND task_id IS NOT DISTINCT FROM ${place.taskId}
         AND channel_id IS NOT DISTINCT FROM ${place.channelId} AND memory_id IS NOT DISTINCT FROM ${place.memoryId}
         AND user_id IS NOT DISTINCT FROM ${place.userId} AND key = ${key} AND item_key IS NULL
       FOR UPDATE`;
    const at = new Date().toISOString();
    const row = rows[0] ? await tx.chatbotValue.findUniqueOrThrow({ where: { id: rows[0].id }, select: { value: true, isEncrypted: true, logNextSeq: true } }) : null;
    const current = row ? { log: parseLogValue(plain(row), row.logNextSeq ?? 1), logNextSeq: row.logNextSeq ?? 1 } : emptyLog();
    if (current.log.entries.length >= CHATBOT_VALUE_LIMITS.logEntries) return { refused: 'OVER_LIMIT' };
    const next = appendLogEntries(current.log, current.logNextSeq, [{ at, value: write.value }]);
    if (row) {
      await tx.chatbotValue.update({ where: { id: rows[0].id }, data: { value: stored(next.log), logNextSeq: next.logNextSeq, ...columns } });
    } else {
      await create(null, stored(next.log), next.logNextSeq);
    }
    return { saved: true };
  }

  // A list item. The model answers a key it was shown or "new", never one it made up; no item means the active one.
  const note = activeNoteOf(write);
  if (note) await lockName(tx, note.place, note.key);
  const activeKey = note?.key ?? null;
  const activePlace = note?.place ?? place;
  let itemKey = write.item;
  if (itemKey === null) {
    const active = activeKey ? await tx.chatbotValue.findFirst({ where: exactWhere(activePlace, activeKey, null), select: { value: true, isEncrypted: true } }) : null;
    const named = active ? plain(active) : null;
    if (typeof named !== 'string') return { refused: 'INVENTED_ITEM_KEY' };
    itemKey = named;
  }
  if (itemKey === 'new') {
    const items = await tx.chatbotValue.findMany({ where: { ...exactWhere(place, key, null), itemKey: { not: null } }, select: { itemKey: true } });
    if (items.length >= CHATBOT_VALUE_LIMITS.listItems) return { refused: 'OVER_LIMIT' };
    itemKey = newItemKey(write.value, sealing !== null, new Set(items.map(i => i.itemKey!)), () => randomUUID().replace(/-/g, '').slice(0, 12));
    await create(itemKey, stored(write.value), null);
  } else {
    const row = await tx.chatbotValue.findFirst({ where: exactWhere(place, key, itemKey), select: { id: true } });
    if (!row) return { refused: 'INVENTED_ITEM_KEY' };
    await tx.chatbotValue.update({ where: { id: row.id }, data: { value: stored(write.value), ...columns } });
  }
  // The item being talked about is held in the chat. It is the platform's own note, not a field: it is not counted or reported.
  if (activeKey) {
    const active = await tx.chatbotValue.findFirst({ where: exactWhere(activePlace, activeKey, null), select: { id: true, shape: true } });
    if (!active) {
      await tx.chatbotValue.create({
        data: { ...activePlace, key: activeKey, itemKey: null, shape: 'SINGLE', value: stored(itemKey), logNextSeq: null, ...columns, shared: activePlace.shared, createdBy: write.writer.userId },
        select: { id: true },
      });
    } else if (active.shape === 'SINGLE') {
      await tx.chatbotValue.update({ where: { id: active.id }, data: { value: stored(itemKey), ...columns, shared: activePlace.shared } });
    }
  }
  return { saved: true };
}

/**
 * The item keys of the lists a turn may name, per field name: what the model is shown (item 7). Read through the turn's
 * own access, so an item the turn may not read is never shown.
 */
export async function chatbotValueListKeys(
  db: Reader,
  turn: ChatbotValueTurn,
  lists: ReadonlyArray<{ name: string; place: ChatbotValuePlace; key: string }>,
): Promise<Map<string, string[]>> {
  const keys = new Map<string, string[]>();
  if (lists.length === 0) return keys;
  const access = await chatbotValueReadFilter({ kind: 'turn', turn });
  for (const list of lists) {
    const rows = await db.chatbotValue.findMany({
      where: { AND: [access, { ...exactWhere(list.place, list.key, null), itemKey: { not: null } }] },
      select: { itemKey: true },
      orderBy: { itemKey: 'asc' },
      take: CHATBOT_VALUE_LIMITS.listItems,
    });
    keys.set(list.name, rows.map(r => r.itemKey!));
  }
  return keys;
}

/**
 * #6332 A1, for the Agent purge's report (#6616): how many values a purge removes with `memoryId`. A value kept with that
 * memory goes with it; a value narrowed to a removed channel (`removedChannels`) goes with the channel, counted here
 * unless it is kept with another memory the same call removes (`purgedMemoryIds`), so each row is counted once per call.
 * A count only: no value leaves this file.
 */
export function countChatbotValuesRemovedWith(
  db: Reader,
  removal: { memoryId: string; removedChannels: Prisma.ChannelWhereInput; purgedMemoryIds: string[] },
): Promise<number> {
  return db.chatbotValue.count({ where: { OR: [
    { memoryId: removal.memoryId },
    { channel: removal.removedChannels, OR: [{ memoryId: null }, { memoryId: { notIn: removal.purgedMemoryIds } }] },
  ] } });
}

/**
 * #6332 A2, `auth`'s slot `erasePersonChatbotValues` (slot ruling, amalit-server#6332 issue comment 8195079814): every value
 * about the erased person, in every App, shared or not. A hard delete in the deletion's own transaction, so a rerun after a
 * serialization failure finds nothing more to delete. A count only: no key, value or row id leaves this file.
 */
export async function eraseChatbotValuesAboutPerson(tx: Prisma.TransactionClient, userId: string): Promise<{ removed: number }> {
  const { count } = await tx.chatbotValue.deleteMany({ where: { userId } });
  return { removed: count };
}
