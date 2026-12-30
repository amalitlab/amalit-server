/**
 * amalit-server#6332 Slice A: the only door to the chatbot's saved values (`chatbot_values`). Every read in production code
 * goes through {@link readChatbotValues}, whose rows are decided by `access.ts` alone; the writes (A2), the deletes (A4) and
 * the merge (A5) join this file. No other production file names the table or its Prisma delegate
 * (`chatbotValueOnlyDoor6332.test.ts`).
 */
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { log } from '../../../../shared/lib/log/index.js';
import { chatbotValueReadFilter, type ChatbotValueReader } from './access.js';
import { appendLogEntries, LogValueMalformed, parseLogValue } from './logValue.js';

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
