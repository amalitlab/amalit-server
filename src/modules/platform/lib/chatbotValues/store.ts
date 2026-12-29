/**
 * amalit-server#6332 Slice A: the only door to the chatbot's saved values (`chatbot_values`). Every read in production code
 * goes through {@link readChatbotValues}, whose rows are decided by `access.ts` alone; the writes (A2), the deletes (A4) and
 * the merge (A5) join this file. No other production file names the table or its Prisma delegate
 * (`chatbotValueOnlyDoor6332.test.ts`).
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { chatbotValueReadFilter, type ChatbotValueReader } from './access.js';
import { appendLogEntries, parseLogValue } from './logValue.js';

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
 * Raised when an account merge meets what it may not settle on its own, aborting the merge (nothing is half moved):
 * - `ENCRYPTED_LOG`: two encrypted logs in one place; appending needs the memory's key (#6909 replaces this throw);
 * - `SHAPE_CLASH`: one name in one place with a different shape on each account, which Holger has yet to rule (QAOV); until
 *   then the merge deletes nothing and refuses.
 * The message names the case and a count only, never a key, a value or a row id.
 */
export class ChatbotValueMergeRefused extends Error {
  constructor(readonly reason: 'ENCRYPTED_LOG' | 'SHAPE_CLASH', readonly count: number) {
    super(`The account merge cannot settle ${count} chatbot value(s) saved under the same name in the same place for both accounts (${reason}); the merge is refused.`);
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

/**
 * amalit-server#6332 Slice B (item 14, acceptance 16; hrn:node:hadronmemory.com:specs:cor:cht:010:02, "Cloning and merging";
 * D-2026-12-08-011; the gate's rulings on #6332 of 2026-12-29, Xenophon's Q2 re-ruling after Victor's spec check): every value
 * about `sourceUserId` becomes a value about `targetUserId`, inside the account merge's own transaction (platform's
 * `usersMerged` handler). For a name both accounts have in one place, in the same shape:
 * - a single value keeps the one written later, with the share setting it was written with; a tie keeps the survivor's;
 * - a list keeps every item, an item with the same key keeps the newer (a tie keeps the survivor's);
 * - a log: the source's entries are appended to the survivor's in their own order with new numbers (`logValue.ts`), each
 *   keeping its `at`, so `.last` is the source's last entry;
 * - a list or log that ends up mixing share settings becomes not shared as a whole: no value that was not shared is shared
 *   after the merge;
 * - nothing is cut past a limit (Q3: a merge is not a write; the next write is refused by the normal rule).
 * Two shapes under one name (QAOV, open) and two encrypted logs in one place (#6909) refuse the merge. The move is raw SQL so
 * `updated_at` is not restamped: a move is not a write, and the later-write rule compares real write times. Afterwards no
 * row names the merged account.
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
  const survivorByName = new Map<string, MergeRow[]>();
  for (const r of rows) if (r.user_id === targetUserId) survivorByName.set(nameOf(r), [...(survivorByName.get(nameOf(r)) ?? []), r]);
  const sourceRows = rows.filter((r) => r.user_id === sourceUserId);

  const shapeClashes = sourceRows.filter((s) => (survivorByName.get(nameOf(s)) ?? []).some((t) => t.shape !== s.shape)).length;
  if (shapeClashes > 0) throw new ChatbotValueMergeRefused('SHAPE_CLASH', shapeClashes);

  const deletions: string[] = [];
  const logs: Array<{ source: MergeRow; target: MergeRow }> = [];
  const mixedNames = new Set<string>();
  for (const s of sourceRows) {
    const theirs = survivorByName.get(nameOf(s)) ?? [];
    if (s.shape !== 'SINGLE' && theirs.some((t) => t.shared !== s.shared)) mixedNames.add(nameOf(s));
    const t = theirs.find((r) => r.item_key === s.item_key);
    if (!t) continue;
    if (s.shape === 'LOG') logs.push({ source: s, target: t });
    else deletions.push(s.updated_at.getTime() > t.updated_at.getTime() ? t.id : s.id);
  }

  const sealed = logs.filter((l) => l.source.is_encrypted || l.target.is_encrypted).length;
  if (sealed > 0) throw new ChatbotValueMergeRefused('ENCRYPTED_LOG', sealed);
  for (const { source, target } of logs) {
    const theirs = parseLogValue(target.value, target.log_next_seq ?? 1);
    const mine = parseLogValue(source.value, source.log_next_seq ?? 1);
    const merged = appendLogEntries(theirs, target.log_next_seq ?? 1, mine.entries);
    await tx.$executeRaw`UPDATE chatbot_values SET value = ${JSON.stringify(merged.value)}::jsonb, log_next_seq = ${merged.logNextSeq}
      WHERE id = ${target.id}`;
    deletions.push(source.id);
  }

  // The losers go before the move, so the move never meets the one-value-per-place index.
  if (deletions.length > 0) await tx.$executeRaw`DELETE FROM chatbot_values WHERE id = ANY(${deletions})`;
  await tx.$executeRaw`UPDATE chatbot_values SET user_id = ${targetUserId} WHERE user_id = ${sourceUserId}`;
  // A list or log mixing share settings becomes not shared as a whole (every row of the name is now the survivor's).
  const mixedIds = rows.filter((r) => mixedNames.has(nameOf(r)) && !deletions.includes(r.id)).map((r) => r.id);
  if (mixedIds.length > 0) await tx.$executeRaw`UPDATE chatbot_values SET shared = false WHERE id = ANY(${mixedIds})`;
}
