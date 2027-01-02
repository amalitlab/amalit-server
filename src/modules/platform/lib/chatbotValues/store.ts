/**
 * amalit-server#6332 Slice A: the only door to the chatbot's saved values (`chatbot_values`). Every read in production code
 * goes through {@link readChatbotValues}, whose rows are decided by `access.ts` alone; the writes (A2), the deletes (A4) and
 * the merge (A5) join this file. No other production file names the table or its Prisma delegate
 * (`chatbotValueOnlyDoor6332.test.ts`).
 */
import { randomUUID } from 'node:crypto';
import { GraphQLError } from 'graphql';
import type { ChatbotValueScope, Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { log } from '../../../../shared/lib/log/index.js';
import { encryptString, type EncryptionKey } from '../../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey, isAuthenticatedDataEnvelope } from '../../../core/lib/nodeCrypto.js';
import type { ValueWord, ValueWordRef, ValueWordsView } from '../../../core/lib/valueWords.js';
import {
  chatbotValueReadFilter, type ChatbotValuePlace, type ChatbotValueReader, type ChatbotValueReadTurn, type ChatbotValueTurn,
} from './access.js';
import { activeItemKey, CHATBOT_VALUE_LIMITS, newItemKey, type ValueStore } from './fields.js';
import { appendLogEntries, emptyLog, lastLogEntry, LogValueMalformed, parseLogValue } from './logValue.js';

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
  logNextSeq: true,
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

const WORD_PLACE: Record<ValueWord, { scope: 'APP' | 'TASK' | 'CHANNEL'; aboutPerson: boolean }> = {
  app: { scope: 'APP', aboutPerson: false },
  task: { scope: 'TASK', aboutPerson: false },
  channel: { scope: 'CHANNEL', aboutPerson: false },
  user: { scope: 'APP', aboutPerson: true },
  'task.user': { scope: 'TASK', aboutPerson: true },
  'channel.user': { scope: 'CHANNEL', aboutPerson: true },
};

/**
 * #6332 A3: what a turn's template or conditions name, read through the turn's own access (`access.ts`, the Agent in its
 * turn) and nothing else: the App's values, the task's, this chat's, and the turn's person's own, a value that person has
 * not shared only when they are alone in the chat. The view by word, for `core`'s four words (`valueWords.ts`):
 *  - a single value reads as itself;
 *  - a log as `{ last, entries }`: `last` is the newest entry's value (`{{user.weight.last}}`), `entries` every entry with
 *    its `seq` and `at`, oldest first;
 *  - a list as its items, `[{ key, value }]` by key (Proposed: the spec names how a list is shown to the model, not how a
 *    template reads it).
 * A value kept with an encrypted memory whose key is not open is left out, as is a log whose stored form is broken (logged
 * by its field name, never its value).
 */
export async function readTurnValueWords(
  db: Reader,
  turn: ChatbotValueReadTurn,
  refs: readonly ValueWordRef[],
  sealingFor: (memoryId: string) => ChatbotValueSealing | 'locked',
): Promise<ValueWordsView> {
  const view: ValueWordsView = {};
  const wanted = refs.filter(ref => !WORD_PLACE[ref.word].aboutPerson || turn.personId);
  if (wanted.length === 0) return view;
  const rows = await readChatbotValues(db, { kind: 'turn', turn }, {
    OR: wanted.map(ref => ({
      scope: WORD_PLACE[ref.word].scope,
      key: ref.key,
      userId: WORD_PLACE[ref.word].aboutPerson ? turn.personId : null,
    })),
  });
  const lists = new Map<string, Array<{ key: string; value: unknown }>>();
  for (const row of rows) {
    // The access filter answers no one else's value; a row about anyone but the turn's person is never placed.
    if (row.userId !== null && row.userId !== turn.personId) continue;
    const word = (row.userId === null ? { APP: 'app', TASK: 'task', CHANNEL: 'channel' } : { APP: 'user', TASK: 'task.user', CHANNEL: 'channel.user' })[row.scope] as ValueWord;
    let value: unknown = row.value;
    if (row.isEncrypted) {
      const sealing = row.memoryId ? sealingFor(row.memoryId) : 'locked';
      if (sealing === 'locked') continue;
      try {
        value = sealing.open(row.value);
      } catch {
        // A sealed value that does not open under the memory's key (a corrupt or foreign envelope) is left out like a
        // locked one, so one bad row never fails the prompt. Named by its field only, never its value or row.
        log.error({ event: 'chatbot_value_unopenable', word, key: row.key }, 'a sealed chatbot value does not open; the turn reads it as absent');
        continue;
      }
    }
    if (row.shape === 'LOG') {
      try {
        const parsed = parseLogValue(value, row.logNextSeq ?? 1);
        value = { last: lastLogEntry(parsed)?.value ?? null, entries: parsed.entries };
      } catch (e) {
        if (!(e instanceof LogValueMalformed)) throw e;
        log.error({ event: 'chatbot_value_log_malformed', word, key: row.key, reason: e.reason }, 'a stored chatbot log is malformed; the turn reads it as absent');
        continue;
      }
    }
    const [top, person] = word.split('.') as ['app' | 'task' | 'channel' | 'user', 'user' | undefined];
    // Null-prototype bags: a stored key `__proto__` is a key like any other, never the bag's prototype.
    const bag = (view[top] ??= Object.create(null) as Record<string, unknown>);
    const into = person ? ((bag.user ??= Object.create(null)) as Record<string, unknown>) : bag;
    if (row.shape === 'LIST_ITEM') {
      const name = `${word}\u0000${row.key}`;
      let items = lists.get(name);
      if (!items) lists.set(name, items = []);
      items.push({ key: row.itemKey!, value });
      into[row.key] = items;
    } else {
      into[row.key] = value;
    }
  }
  // A list reads by item key in code-unit order whatever order the rows came in (the query's order follows the database's
  // collation, which can differ: `Tram` before `fado` here, after it in en_US). A log needs no sort: `parseLogValue`
  // refuses entries that are not strictly ascending by `seq`, and such a log is read as absent above.
  for (const items of lists.values()) items.sort((a, b) => byItemKey(a.key, b.key));
  return view;
}

/**
 * The one order of a list's item keys, for the template's read and the keys the model is shown alike: by UTF-16 code unit
 * (`"10"` before `"2"`, `"Tram"` before `"fado"`), never the database's collation, so both agree on every cluster.
 */
export function byItemKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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
 * which no field key can spell (`isValueKey` reserves `active-`), so `app.items` and `channel.items` never share one.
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
      await tx.chatbotValue.update({ where: { id: rows[0].id }, data: { value: stored(next.value), logNextSeq: next.logNextSeq, ...columns } });
    } else {
      await create(null, stored(next.value), next.logNextSeq);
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
    keys.set(list.name, rows.map(r => r.itemKey!).sort(byItemKey));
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

/**
 * Why an account merge refuses the chatbot values (#9545), each with its own code:
 * - `MIXED_SHAPES` (`MERGE_CHATBOT_SHAPES_MIXED`): one account holds a name in one place in more than one shape, the
 *   state hrn:node:hadronmemory.com:specs:cor:cht:010:02 says cannot exist (A2's write door refuses it under the name's lock,
 *   #6332). It means a write door failed, and settling it would delete a person's words on a guess, so the merge refuses
 *   (Xenophon's ruling on #9545). The count is the number of (account, name) pairs: one name mixed on both accounts counts 2.
 * - `ENCRYPTED_LOG` (`MERGE_CHATBOT_LOG_ENCRYPTED`): a log in one place that both accounts have, where EITHER side is
 *   encrypted. Both sealed: appending needs the memory's key. One sealed: plaintext is never appended into a sealed log, and a
 *   sealed log is never appended into plaintext (#6909 replaces this refusal).
 * - `MALFORMED_LOG` (`MERGE_CHATBOT_LOG_MALFORMED`): a log the merge would append to or from breaks the format (`logValue.ts`).
 * The message and the extensions carry the case and a count only, never a key, a value, a person or a row id. The merge
 * judges every refusal before its first write, and the whole account merge's transaction rolls back with it.
 */
export type ChatbotValueMergeRefusal = 'MIXED_SHAPES' | 'ENCRYPTED_LOG' | 'MALFORMED_LOG';

const MERGE_REFUSALS: Record<ChatbotValueMergeRefusal, { code: string; says: (count: number) => string }> = {
  MIXED_SHAPES: {
    code: 'MERGE_CHATBOT_SHAPES_MIXED',
    says: (n) => `${n} chatbot value name(s) are saved in more than one shape for one account in one place, which no write allows`,
  },
  ENCRYPTED_LOG: {
    code: 'MERGE_CHATBOT_LOG_ENCRYPTED',
    says: (n) => `${n} chatbot log(s) saved under the same name in the same place for both accounts are encrypted on either side`,
  },
  MALFORMED_LOG: {
    code: 'MERGE_CHATBOT_LOG_MALFORMED',
    says: (n) => `${n} stored chatbot log(s) saved under the same name in the same place for both accounts are malformed`,
  },
};

export class ChatbotValueMergeRefused extends GraphQLError {
  constructor(readonly reason: ChatbotValueMergeRefusal, readonly count: number) {
    const refusal = MERGE_REFUSALS[reason];
    super(`The account merge is refused and nothing changed: ${refusal.says(count)}.`,
      { extensions: { code: refusal.code, valueCount: count } });
    this.name = 'ChatbotValueMergeRefused';
  }
}

type MergeRow = {
  id: string; user_id: string; app_id: string; scope: string; task_id: string | null; channel_id: string | null;
  memory_id: string | null; key: string; item_key: string | null; shape: string; shared: boolean | null;
  value: unknown; is_encrypted: boolean; log_next_seq: number | null; updated_at: Date;
};

/** A name in one place: the place key without the person and the item. A list's items share it. */
const nameOf = (r: MergeRow) => JSON.stringify([r.app_id, r.scope, r.task_id, r.channel_id, r.memory_id, r.key]);

/** One account's rows under one name in one place, grouped once (#9545 p3 (6)): by item key, their shapes, their latest write. */
type NameSide = { rows: MergeRow[]; byItem: Map<string | null, MergeRow>; shapes: Set<string>; shared: Set<boolean | null>; latest: number };

function sidesByName(rows: MergeRow[]): Map<string, NameSide> {
  const sides = new Map<string, NameSide>();
  for (const r of rows) {
    const name = nameOf(r);
    let side = sides.get(name);
    if (!side) sides.set(name, side = { rows: [], byItem: new Map(), shapes: new Set(), shared: new Set(), latest: -Infinity });
    side.rows.push(r);
    side.byItem.set(r.item_key, r);
    side.shapes.add(r.shape);
    side.shared.add(r.shared);
    side.latest = Math.max(side.latest, r.updated_at.getTime());
  }
  return sides;
}

/**
 * amalit-server#6332 Slice B (item 14, acceptance 16; hrn:node:hadronmemory.com:specs:cor:cht:010:02, "Cloning and merging";
 * D-2026-12-08-011; the gate's rulings on #6332 of 2026-12-29, Xenophon's Q2 re-ruling after Victor's spec check; #9545): every
 * value about `sourceUserId` becomes a value about `targetUserId`, inside the account merge's own transaction (platform's
 * `usersMerged` handler). A name is a key in one whole place (App, scope, task, Channel, memory): the same key in another
 * place is another name and is never paired. For a name both accounts have in one place, in the same shape:
 * - a single value keeps the one written later, with the share setting it was written with; a tie keeps the survivor's;
 * - a list keeps every item, an item with the same key keeps the newer (a tie keeps the survivor's);
 * - a log: the source's entries are appended to the survivor's in their own order with new numbers (`logValue.ts`), each
 *   keeping its `at`, so `.last` is the source's last entry;
 * - a list or log that ends up mixing share settings becomes not shared as a whole: no value that was not shared is shared
 *   after the merge;
 * - nothing is cut past a limit (Q3: a merge is not a write; the next write is refused by the normal rule).
 * Two shapes under one name, one on each account (Holger's QAOV, answered A): the shape written last stays, judged by each
 * side's latest write under that name (a tie keeps the survivor's); the other side's values under that name are deleted, and
 * the merge reports only how many (`merge.chatbot_values_shape_settled`, the shared logger, after its last write). Each side is one shape here: one
 * account never holds a name in two shapes (A2's write door, under the name's lock), and if one does the merge refuses
 * before anything else ({@link ChatbotValueMergeRefused} `MIXED_SHAPES`, Xenophon's ruling on #9545), as it does for a log
 * pair that either side has encrypted (`ENCRYPTED_LOG`, #6909) or that is malformed (`MALFORMED_LOG`). Every refusal is
 * judged, and every log read, before the first write. The move is raw SQL so `updated_at` is not restamped: a move is not a
 * write, and the later-write rule compares real write times. Afterwards no row names the merged account.
 */
export async function mergeChatbotValuesOfUsers(
  tx: Prisma.TransactionClient,
  sourceUserId: string,
  targetUserId: string,
): Promise<void> {
  const rows = await tx.$queryRaw<MergeRow[]>`
    SELECT id, user_id, app_id, scope::text AS scope, task_id, channel_id, memory_id, key, item_key, shape::text AS shape,
           shared, value, is_encrypted, log_next_seq, updated_at
      FROM chatbot_values WHERE user_id IN (${sourceUserId}, ${targetUserId})
     ORDER BY id
       FOR UPDATE`;
  const survivorByName = sidesByName(rows.filter((r) => r.user_id === targetUserId));
  const sourceByName = sidesByName(rows.filter((r) => r.user_id === sourceUserId));

  // #9545 p2 (2): a name in more than one shape inside one account is refused, never settled from part of a side.
  const mixedShapes = [...survivorByName.values(), ...sourceByName.values()].filter((side) => side.shapes.size > 1).length;
  if (mixedShapes > 0) throw new ChatbotValueMergeRefused('MIXED_SHAPES', mixedShapes);

  const deletions = new Set<string>();
  const unshareNames = new Set<string>();
  const logs: Array<{ source: MergeRow; target: MergeRow }> = [];
  let settled = 0;
  for (const [name, mine] of sourceByName) {
    const theirs = survivorByName.get(name);
    if (!theirs) continue;
    const [shape] = mine.shapes;
    if (!theirs.shapes.has(shape)) {
      // QAOV (A): each account holds the name in another shape; the side written last stays whole, the other side goes.
      const loser = mine.latest > theirs.latest ? theirs : mine;
      for (const r of loser.rows) deletions.add(r.id);
      settled += loser.rows.length;
      continue;
    }
    if (shape !== 'SINGLE' && new Set([...mine.shared, ...theirs.shared]).size > 1) unshareNames.add(name);
    for (const s of mine.rows) {
      const t = theirs.byItem.get(s.item_key);
      if (!t) continue;
      if (shape === 'LOG') logs.push({ source: s, target: t });
      else deletions.add(s.updated_at.getTime() > t.updated_at.getTime() ? t.id : s.id);
    }
  }

  // One side sealed refuses too (`||`, not `&&`): see ChatbotValueMergeRefused.
  const sealed = logs.filter((l) => l.source.is_encrypted || l.target.is_encrypted).length;
  if (sealed > 0) throw new ChatbotValueMergeRefused('ENCRYPTED_LOG', sealed);
  const appends = logs.map(({ source, target }) => {
    try {
      const theirs = parseLogValue(target.value, target.log_next_seq ?? 1);
      const mine = parseLogValue(source.value, source.log_next_seq ?? 1);
      return { source, target, merged: appendLogEntries(theirs, target.log_next_seq ?? 1, mine.entries) };
    } catch (e) {
      if (e instanceof LogValueMalformed) return null;
      throw e;
    }
  });
  const readable = appends.filter((a) => a !== null);
  if (readable.length < appends.length) throw new ChatbotValueMergeRefused('MALFORMED_LOG', appends.length - readable.length);

  // Every refusal is judged; the writes start here.
  for (const { source, target, merged } of readable) {
    await tx.$executeRaw`UPDATE chatbot_values SET value = ${JSON.stringify(merged.value)}::jsonb, log_next_seq = ${merged.logNextSeq}
      WHERE id = ${target.id}`;
    deletions.add(source.id);
  }

  // The losers go before the move, so the move never meets the one-value-per-place index.
  if (deletions.size > 0) await tx.$executeRaw`DELETE FROM chatbot_values WHERE id = ANY(${[...deletions]})`;
  await tx.$executeRaw`UPDATE chatbot_values SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;
  // A list or log mixing share settings becomes not shared as a whole (every row of the name is now the survivor's).
  const unshareIds = rows.filter((r) => unshareNames.has(nameOf(r)) && !deletions.has(r.id)).map((r) => r.id);
  if (unshareIds.length > 0) await tx.$executeRaw`UPDATE chatbot_values SET shared = false WHERE id = ANY(${unshareIds})`;
  // The report comes after this handler's last write, so a refused or failed merge step here emits none. It is written inside
  // the account merge's transaction: a later step of that merge that aborts it (or a 40001 the merge retries) can still leave
  // a line for a merge that did not commit, so it reports what was settled in an attempt, not what committed.
  if (settled > 0) log.info({ event: 'merge.chatbot_values_shape_settled', deleted: settled }, 'chatbot values settled by shape on an account merge');
}

/**
 * #6332 A4 (item 12, acceptance 14; D-2026-12-13-009 "outright, never soft"): a chat is deleted, so its own `channel.`
 * values go for good, in the delete's transaction. What it saved for the App, a task or a person has no channel id (the
 * place rules of `chatbot-values-invariants.sql`) and stays. A soft delete fires no foreign key, so this is the delete; the
 * cascade on `channel_id` is a backstop for a hard delete only. Answers a count, never a row.
 */
export async function deleteChatbotValuesOfChat(tx: Prisma.TransactionClient, channelId: string): Promise<{ removed: number }> {
  const { count } = await tx.chatbotValue.deleteMany({ where: { channelId } });
  return { removed: count };
}

/**
 * #6332 A4 (acceptance 14): a memory is deleted with its Channels (`channelsOfMemory.softDeleteAll`), so the values kept
 * with it go, whoever they are about, and so do the values of every chat of it: the Channels the same delete tombstones
 * and any tombstoned before (BLIND F3 on #9777). A value of the App kept nowhere else stays. A row kept with another memory
 * in a chat moved here goes too (security P3 2 on #9777). Both doors that move a chat move its values with it from now on
 * (QAOG: a memory merge, A5, `moveChatbotValuesOfChat`; the offline App-member split, A6, `moveChatbotValuesOfSplitChat`),
 * so such a row is one neither door writes today. A merge or split that ran before A5 and A6 moved its chats WITHOUT their
 * values, so a chat moved then can still have rows kept with the memory it left (#10046 F5). Answers a count only.
 */
export async function deleteChatbotValuesOfMemory(tx: Prisma.TransactionClient, memoryId: string): Promise<{ removed: number }> {
  const { count } = await tx.chatbotValue.deleteMany({ where: { OR: [{ memoryId }, { channel: { memoryId } }] } });
  return { removed: count };
}

/**
 * #6332 A5 (item 13; QAOG, Holger 2026-12-29: a chat's values move with it): a memory merge moves a chat to another
 * memory (`channelsOfMemory.rehome`), so the chat's values kept with the memory it leaves move with it, `channel.` and
 * `channel.user.` alike, in the transaction that moves the chat. A merge takes neither an App-class nor an encrypted
 * memory, so these rows are plaintext and none needs a key. A row of the chat kept with a third memory is that memory's
 * and stays as it is. Rows are locked `FOR UPDATE` in id order first.
 *
 * A row already kept with the destination at the same place can only be a forged pair (the chat was not in that memory
 * when the turn kept it there). Moving onto it would break the place index with the place in the error, on every retry.
 * The store's own rule settles the pair instead (D-2026-12-13-001: the later write wins; a tie keeps the row already kept
 * with the destination). The line logged names the two memories and the count only. Answers the count moved.
 */
export async function moveChatbotValuesOfChat(
  tx: Prisma.TransactionClient,
  { channelId, fromMemoryId, toMemoryId }: { channelId: string; fromMemoryId: string; toMemoryId: string },
): Promise<{ moved: number }> {
  if (fromMemoryId === toMemoryId) return { moved: 0 };
  const locked = await tx.$queryRaw<Array<{ id: string; memory_id: string; place: string; updated_at: Date }>>`
    SELECT v.id, v.memory_id, v.updated_at,
      json_build_array(v.app_id, v.scope, v.task_id, v.channel_id, v.user_id, v.key, v.item_key)::text AS place
    FROM chatbot_values v
    WHERE v.channel_id = ${channelId} AND v.memory_id IN (${fromMemoryId}, ${toMemoryId})
    ORDER BY v.id FOR UPDATE OF v`;
  const keptAt = new Map(locked.filter((r) => r.memory_id === toMemoryId).map((r) => [r.place, r]));
  const gone = new Set<string>();
  for (const row of locked) {
    const twin = row.memory_id === fromMemoryId ? keptAt.get(row.place) : undefined;
    if (!twin) continue;
    gone.add(row.updated_at > twin.updated_at ? twin.id : row.id);
  }
  if (gone.size > 0) {
    await tx.chatbotValue.deleteMany({ where: { id: { in: [...gone] } } });
    log.warn({ event: 'chatbot_values.move_twins_settled', fromMemoryId, toMemoryId, settled: gone.size }, 'chatbot values of one place in both memories of a moved chat settled by the later write');
  }
  const moving = locked.filter((r) => r.memory_id === fromMemoryId && !gone.has(r.id)).map((r) => r.id);
  if (moving.length === 0) return { moved: 0 };
  // Raw, so `updated_at` is not restamped: a move is not a write, and the later-write rule compares real write times.
  const moved = await tx.$executeRaw`UPDATE chatbot_values SET memory_id = ${toMemoryId} WHERE id = ANY(${moving}::text[])`;
  return { moved };
}

/**
 * #9980: lock a chat's values kept with `memoryId` `FOR UPDATE`, in id order (the order `moveChatbotValuesOfChat` locks
 * them in), and answer how many there are. `rehome` asks it before a move across Apps, which such a row refuses. A count.
 */
export async function lockChatValuesKeptWith(
  tx: Prisma.TransactionClient,
  { channelId, memoryId }: { channelId: string; memoryId: string },
): Promise<number> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT v.id FROM chatbot_values v WHERE v.channel_id = ${channelId} AND v.memory_id = ${memoryId} ORDER BY v.id FOR UPDATE OF v`;
  return locked.length;
}

/**
 * #9980 (`channelsOfMemory.chatsHoldingValues`): how many live Channels of `memoryId` hold a value of their own kept with
 * it, the rows a merge's `rehome` would move. A row of one of its chats kept with a third memory is that memory's and is not
 * counted. A count only (acceptance 2: no value, name, chat id or App).
 */
export async function countChatsHoldingValues(db: Prisma.TransactionClient | PrismaClient, memoryId: string): Promise<number> {
  return db.channel.count({ where: { memoryId, deletedAt: null, chatbotValues: { some: { memoryId } } } });
}

/**
 * #6332 A6: the rows the offline App-member split judges, hashes into its proof and counts: the values of `channelIds` kept
 * with one of `memoryIds` or with no memory (the split refuses those, Jamir BLIND P2-3), whole (a sealed value as its
 * ciphertext), in id order. The split's preview and apply only.
 */
export async function chatbotValuesOfSplitChats(
  tx: Prisma.TransactionClient,
  { channelIds, memoryIds }: { channelIds: string[]; memoryIds: string[] },
) {
  return tx.chatbotValue.findMany({ where: { channelId: { in: channelIds }, OR: [{ memoryId: { in: memoryIds } }, { memoryId: null }] }, orderBy: { id: 'asc' } });
}

/**
 * #10046 (AT0.20109.1.90 F5): how many chatbot values the offline App-member split leaves kept with each source memory, by
 * scope: every value kept with one of `memoryIds` except those the split moves. It moves a row of a moved chat only when the
 * row is kept with the chat's MAPPED source memory, so `moved` names (memory, chat) PAIRS: a row of a moved chat kept with
 * another source memory of the group is left, and counted here (BLIND P2, #10107). A memory's own values (`APP`, `TASK` and
 * `user.` ones) and a value of a chat that stays are left too. A count per (memory, scope), in that order; no key, place or value.
 */
export async function countChatbotValuesLeftWithSplitSources(
  tx: Prisma.TransactionClient,
  { memoryIds, moved }: { memoryIds: string[]; moved: Array<{ memoryId: string; channelId: string }> },
): Promise<Array<{ memoryId: string; scope: ChatbotValueScope; count: number }>> {
  const groups = await tx.chatbotValue.groupBy({
    by: ['memoryId', 'scope', 'channelId'],
    where: { memoryId: { in: memoryIds } },
    _count: { _all: true },
  });
  const movedPairs = new Set(moved.map((m) => `${m.memoryId}\u0000${m.channelId}`));
  const left = new Map<string, { memoryId: string; scope: ChatbotValueScope; count: number }>();
  for (const g of groups) {
    if (g.channelId !== null && movedPairs.has(`${g.memoryId}\u0000${g.channelId}`)) continue;
    const key = `${g.memoryId}\u0000${g.scope}`;
    const entry = left.get(key) ?? { memoryId: g.memoryId!, scope: g.scope, count: 0 };
    entry.count += g._count._all;
    left.set(key, entry);
  }
  return [...left.values()].sort((x, y) => x.memoryId.localeCompare(y.memoryId) || x.scope.localeCompare(y.scope));
}

/**
 * #6332 A6 (item 13; QAOG; plan amendment 2, issue comment 8267809093): the offline App-member split moves a chat to the
 * destination memory (`applyMemberSplitGroup`), so the chat's values kept with the memory it leaves, `channel.` and
 * `channel.user.` alike, move with it in the split's transaction: opened under the source's key, sealed under the
 * destination's. The split holds `chatbot_values` in EXCLUSIVE mode, counted these rows into its proof, and refused in its
 * preview a sealed row that does not open under the source key (`CHATBOT_VALUE_UNREADABLE`), so one that does not open here
 * throws and the whole split rolls back. An encrypted source never lands on a plaintext destination (the split refuses the
 * downgrade). Each row takes the chat's mapped App (`app.to`): a turn stamps the App of the chat's memory, so a row left with
 * the source's App would be read by no turn at the destination (Ruth SECURITY F1 on #9973); a row of any App but the source's
 * is refused (the preview blocks it as `CHATBOT_VALUE_APP_CONFLICT`). A row of the chat kept with a third memory is that memory's and stays. Raw, so `updated_at` is not restamped:
 * a move is not a write. Answers the count moved; no value, key or place is logged or returned.
 */
export async function moveChatbotValuesOfSplitChat(
  tx: Prisma.TransactionClient,
  move: {
    channelId: string; fromMemoryId: string; toMemoryId: string; sourceKey?: EncryptionKey; destination: { isEncrypted: boolean; key?: EncryptionKey };
    /** The source memory's App (the one a turn there stamps) and the chat's mapped App, which the moved rows take. */
    app: { from: string; to: string };
  },
): Promise<{ moved: number }> {
  if (move.fromMemoryId === move.toMemoryId) return { moved: 0 };
  // An encrypted destination without its key would get plaintext: refuse, never write.
  if (move.destination.isEncrypted && !move.destination.key) throw new Error('SPLIT_DESTINATION_KEY_REQUIRED');
  const rows = await tx.$queryRaw<Array<{ id: string; app_id: string; value: Prisma.JsonValue; is_encrypted: boolean }>>`
    SELECT id, app_id, value, is_encrypted FROM chatbot_values
    WHERE channel_id = ${move.channelId} AND memory_id = ${move.fromMemoryId}
    ORDER BY id FOR UPDATE`;
  // The preview refused a row of another App (`CHATBOT_VALUE_APP_CONFLICT`) and the proof holds the rows; refuse again here.
  if (rows.some((r) => r.app_id !== move.app.from)) throw new Error('SPLIT_CHATBOT_VALUE_APP_CONFLICT');
  // A sealed value never lands in plaintext (the split refuses the downgrade in its preview; refuse again), judged on every row BEFORE
  // the first write, so a refusal leaves nothing half moved even before the transaction rolls back (#10046, Xenophon's gate (a)).
  if (!move.destination.isEncrypted && rows.some((r) => r.is_encrypted)) throw new Error('SPLIT_DESTINATION_DOWNGRADE');
  // The preview refuses an occupied destination (`CHATBOT_VALUE_DESTINATION_OCCUPIED`); should the place index still refuse, the
  // driver's detail names the key columns, so it is replaced by a code that carries none (Jamir BLIND P2-2).
  const place = async (write: () => Promise<unknown>): Promise<void> => {
    try {
      await write();
    } catch (e) {
      const err = e as { code?: unknown; meta?: { code?: unknown } };
      if (err.code === 'P2010' && err.meta?.code === '23505') throw new Error('SPLIT_CHATBOT_VALUE_PLACE_TAKEN');
      throw e;
    }
  };
  for (const row of rows) {
    // The branch is the ROW's own `is_encrypted` and the destination, never the shape of the value (#10046 F7, AT0.20109.1.90).
    if (!row.is_encrypted && !move.destination.isEncrypted) {
      // Plaintext to plaintext: the value and `is_encrypted` stay as stored, byte for byte (no round trip through JSON.stringify and
      // `::jsonb`, which would rewrite it); only the place and the App change.
      await place(() => tx.$executeRaw`UPDATE chatbot_values SET memory_id = ${move.toMemoryId}, app_id = ${move.app.to} WHERE id = ${row.id}`);
      continue;
    }
    let plain: unknown = row.value;
    if (row.is_encrypted) {
      if (!move.sourceKey || !isAuthenticatedDataEnvelope(row.value, move.sourceKey)) throw new Error('SPLIT_CHATBOT_VALUE_UNREADABLE');
      plain = decryptNodeFieldsWithKey({ data: row.value }, move.sourceKey).data;
    }
    // Here the destination is encrypted (an encrypted row to a plaintext one was refused above): opened plaintext or re-opened, sealed.
    const stored = sealChatbotValue(plain, move.destination.key!);
    await place(() => tx.$executeRaw`UPDATE chatbot_values SET value = ${JSON.stringify(stored ?? null)}::jsonb,
        is_encrypted = ${move.destination.isEncrypted}, memory_id = ${move.toMemoryId}, app_id = ${move.app.to} WHERE id = ${row.id}`);
  }
  return { moved: rows.length };
}

/** #6332 A4 (acceptance 14): an App is deleted, so every value of it goes, in `deleteApp`'s transaction. A count only. */
export async function deleteChatbotValuesOfApp(tx: Prisma.TransactionClient, appId: string): Promise<{ removed: number }> {
  const { count } = await tx.chatbotValue.deleteMany({ where: { appId } });
  return { removed: count };
}

/**
 * #6332 A4 (item 12, acceptance 14; cor:aut:020:03): an account deletion is about to hard-delete the person's Apps
 * (`appIds`) and memories (`memoryIds`, the same set the erasure's memory pass removes, the Apps' memories included). Their
 * values go first and explicitly, whoever they are about: the rows of those Apps, the rows kept with those memories and the
 * rows of the chats in them. The values about the person elsewhere go by {@link eraseChatbotValuesAboutPerson}. With the
 * rows deleted here no cascade is left to fire. A count only.
 */
export async function eraseChatbotValuesWithAccount(
  tx: Prisma.TransactionClient,
  { appIds, memoryIds }: { appIds: readonly string[]; memoryIds: readonly string[] },
): Promise<{ removed: number }> {
  if (appIds.length === 0 && memoryIds.length === 0) return { removed: 0 };
  const memories = [...memoryIds];
  const { count } = await tx.chatbotValue.deleteMany({ where: { OR: [
    ...(appIds.length > 0 ? [{ appId: { in: [...appIds] } }] : []),
    ...(memories.length > 0 ? [{ memoryId: { in: memories } }, { channel: { memoryId: { in: memories } } }] : []),
  ] } });
  return { removed: count };
}

/**
 * A value sealed under a memory's key: always the node-style envelope (`{ __enc }`, which `jsonSealing.open` opens), a JSON
 * null, a string and a plaintext that only looks like an envelope included (BLIND F4 on #9777). The node sealing leaves a
 * null as it is, so a row marked sealed would hold no envelope and every later pass would hold it back.
 */
export function sealChatbotValue(value: unknown, key: EncryptionKey): Prisma.InputJsonValue {
  return { __enc: encryptString(JSON.stringify(value ?? null), key) };
}

/**
 * #6332 A4, `core`'s slot member `memoryRowsEncrypted` (acceptance 24; the slot decision of issue comments 8188195945 and
 * 8188217037): a memory is being encrypted, or promoted as an encrypted one, so every value kept with it is sealed under
 * `key`. Asked once by each door, after the flag flipped and under the memory row `FOR SHARE` (the promotion: `FOR
 * UPDATE`), so a turn that read the flag unset has committed before it and is sealed here, and a turn after it seals its
 * own write (`chatbotValueSealingOf`). The rows are locked `FOR UPDATE` in id order before they are judged.
 *
 * Which rows (BLIND F1 on #9777): those kept with the memory (`memory_id`), whose key it is (`chk_chatbot_value_encrypted`).
 * A chat's row with no memory is one a turn wrote while the memory was App-class (a scratch memory: `keptMemoryId` is null
 * there, chatTurnValues.ts); the memory is no longer App-class once it is encrypted, so the row becomes kept with it, as a
 * turn would now keep it, and is sealed. A row of one of its chats kept with another memory (since A5 and A6 the merge and the member split move a
 * chat with its values; one moved before them left its rows with the memory it left) is that memory's to seal, under its
 * key, and is left as it is here.
 *
 * A plaintext row is sealed. A row already marked sealed is left as it is when its envelope authenticates under `key`;
 * one that does not is held back, since sealing it again would hide a value nobody can open. Answers how many rows were
 * held back, so `core` answers its existing `ENCRYPTION_INCOMPLETE`: never a key, a value or a row id. The count and the
 * memory id are logged here for the operator (BLIND F5), nothing else.
 *
 * A row of one of its chats kept with another memory goes with this memory's delete (`deleteChatbotValuesOfMemory`
 * follows the chat), though it is left unsealed here.
 */
export async function sealChatbotValuesOfMemory(
  tx: Prisma.TransactionClient,
  { memoryId, key }: { memoryId: string; key: EncryptionKey },
): Promise<number> {
  const locked = await tx.$queryRaw<Array<{ id: string; value: Prisma.JsonValue; is_encrypted: boolean; memory_id: string | null; place: string; updated_at: Date }>>`
    SELECT v.id, v.value, v.is_encrypted, v.memory_id, v.updated_at,
      json_build_array(v.app_id, v.scope, v.task_id, v.channel_id, v.user_id, v.key, v.item_key)::text AS place
    FROM chatbot_values v
    WHERE v.memory_id = ${memoryId}
       OR (v.memory_id IS NULL AND v.channel_id IN (SELECT c.id FROM channels c WHERE c.memory_id = ${memoryId}))
    ORDER BY v.id FOR UPDATE OF v`;
  // A row to adopt whose place is already kept with the memory cannot arise (only the promotion takes a memory out of the
  // App class, and it seals in the same transaction), but adopting it would break the place index with the place in the
  // error, on every retry. The store's own rule settles the pair instead (D-2026-12-13-001: the later write wins; a tie keeps
  // the row already kept with the memory). Security P3 1 on #9777.
  const keptAt = new Map(locked.filter((r) => r.memory_id !== null).map((r) => [r.place, r]));
  const gone = new Set<string>();
  for (const row of locked) {
    const twin = row.memory_id === null ? keptAt.get(row.place) : undefined;
    if (!twin) continue;
    gone.add(row.updated_at > twin.updated_at ? twin.id : row.id);
  }
  if (gone.size > 0) {
    await tx.chatbotValue.deleteMany({ where: { id: { in: [...gone] } } });
    log.warn({ event: 'chatbot_values.seal_twins_settled', memoryId, settled: gone.size }, 'chatbot values of one place with and without the memory settled by the later write');
  }
  const rows = locked.filter((r) => !gone.has(r.id));
  let heldBack = 0;
  for (const row of rows) {
    if (row.is_encrypted) {
      if (!isAuthenticatedDataEnvelope(row.value, key)) heldBack += 1;
      continue;
    }
    // Raw, so `updated_at` is not restamped: sealing is not a write, and the account merge's later-write rule compares
    // real write times.
    await tx.$executeRaw`UPDATE chatbot_values SET value = ${JSON.stringify(sealChatbotValue(row.value, key))}::jsonb,
      is_encrypted = true, memory_id = ${memoryId} WHERE id = ${row.id}`;
  }
  if (heldBack > 0) log.warn({ event: 'chatbot_values.seal_held_back', memoryId, heldBack }, 'chatbot values marked sealed do not open under the memory key');
  return heldBack;
}
