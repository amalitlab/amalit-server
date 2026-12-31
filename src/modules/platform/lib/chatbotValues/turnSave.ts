/**
 * amalit-server#6332 A2: saving what a turn extracted. Each value the model returned is saved at the place its field's words
 * name, through `access.ts` (where) and `store.ts` (the write), or listed with the reason it was not (item 6,
 * D-2026-12-13-010): the reply always goes back, no value fails the turn, and nothing falls back to another place.
 *
 * Runs in the transaction that writes the assistant message, so the values and the message (with its record of what was
 * not saved) commit together.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import { chatbotValueTurnPlace, type ChatbotValueTurn } from './access.js';
import { Prisma as PrismaRuntime } from '../../../../generated/prisma/index.js';
import { CHATBOT_VALUE_LIMITS, readFieldAnswer, saidNothing, valueBytes, isItemKey, UNSAVED_REASONS, type TurnField, type UnsavedReason, type UnsavedValue } from './fields.js';
import { LogValueMalformed } from './logValue.js';
import {
  chatbotValueLockNames, lockChatbotValueNames, saveChatbotValueInTurn, type ChatbotValueSealing, type ChatbotValueTurnWrite,
} from './store.js';
import { severalPeople, type ChatPeople } from './turnPeople.js';

export interface TurnSaveInput {
  /** The chat as the turn sees it; null when it has no App or no Channel, so nothing can be saved. */
  turn: ChatbotValueTurn | null;
  people: ChatPeople;
  /** The handles of the chat's person members, to their account ids. */
  memberHandles: ReadonlyMap<string, string>;
  /** The stage's declared fields by name; a declared field whose name cannot be saved carries its reason. */
  fields: ReadonlyMap<string, TurnField | { refused: 'UNKNOWN_WORD' | 'BAD_KEY' }>;
  /** What the model returned under `data`. */
  data: Record<string, unknown>;
  /** A turn an App key takes: it saves nothing about a person until A5 (QAOH). */
  keyTurn: boolean;
  writer: { agentId: string | null; workerId: string | null; userId: string | null };
  sealingFor: (memoryId: string) => ChatbotValueSealing | 'locked';
}

/** A field name as the record shows it. The model chose it, so it is bounded; it is never the value. */
function recordedName(name: string): string {
  // The record is stored in the message (jsonb), which holds no NUL and no lone surrogate: either would fail the message
  // itself (BLIND P2 on #9482 at 8fdd9299). Each becomes U+FFFD.
  const clean = name.replace(/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  // Cut by code point, never inside a surrogate pair (BLIND P2 on #9482 at ffbf54c4: a cut at 127 UTF-16 units split an
  // emoji and left the lone surrogate the cleaning had just removed).
  const points = Array.from(clean);
  return points.length > 128 ? `${points.slice(0, 127).join('')}…` : clean;
}

/**
 * The most values one turn's record lists as not saved (BLIND F5 on #9482): the model chooses the names, so the record is
 * bounded like the values. Past it, one more entry says how many were left out.
 */
export const UNSAVED_RECORD_LIMIT = 100;

const isUnsavedReason = (reason: string): reason is UnsavedReason => (UNSAVED_REASONS as readonly string[]).includes(reason);

/**
 * A write the store could not make, which the turn reports as `NOT_STORED` and goes on (BLIND F2 on #9482): a stored log
 * that fails its shape check, or the database refusing the row (invalid data, a constraint, a deadlock, a serialization failure). Any
 * other error is a fault and fails the turn.
 */
/** Data exceptions, integrity violations, and transaction rollbacks (deadlock, serialization). */
const REFUSED_SQLSTATE = /^(22|23|40)/;

function storeRefusalCode(e: unknown): string | null {
  if (e instanceof LogValueMalformed) return 'LOG_SHAPE';
  if (e instanceof PrismaRuntime.PrismaClientKnownRequestError) {
    if (['P2002', 'P2003', 'P2004', 'P2034'].includes(e.code)) return e.code;
    const pg = (e.meta as { code?: unknown } | undefined)?.code;
    if (e.code === 'P2010' && typeof pg === 'string' && REFUSED_SQLSTATE.test(pg)) return pg;
  }
  // A model write the database refuses (a constraint, a trigger, invalid data) reaches here unknown, with the SQLSTATE in
  // its text only (SECURITY P2 on #9482: a check violation came back as this).
  if (e instanceof PrismaRuntime.PrismaClientUnknownRequestError) {
    const pg = /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(e.message)?.[1];
    if (pg && REFUSED_SQLSTATE.test(pg)) return pg;
  }
  return null;
}

/** Whether a JSON value holds the NUL character in a string or a key. */
export function holdsNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some(holdsNul);
  if (value !== null && typeof value === 'object') return Object.entries(value).some(([k, v]) => k.includes('\u0000') || holdsNul(v));
  return false;
}

/** A lock the database would not grant in time (55P03), read like {@link storeRefusalCode}. */
function lockRefusalCode(e: unknown): string | null {
  const text = e instanceof Error ? e.message : '';
  const pg = (e as { meta?: { code?: unknown } })?.meta?.code ?? /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(text)?.[1];
  return pg === '55P03' ? pg : null;
}

export async function saveTurnValues(tx: Prisma.TransactionClient, input: TurnSaveInput): Promise<{ saved: number; unsaved: UnsavedValue[] }> {
  const unsaved: UnsavedValue[] = [];
  let left = 0;
  let saved = 0;
  const several = severalPeople(input.people);
  const writes: Array<{ name: string; write: ChatbotValueTurnWrite }> = [];
  for (const [name, raw] of Object.entries(input.data)) {
    // Nothing said, bare or wrapped (#9820): nothing to save, and nothing to report.
    if (saidNothing(raw)) continue;
    const refuse = (reason: UnsavedReason) => {
      if (unsaved.length < UNSAVED_RECORD_LIMIT) unsaved.push({ field: recordedName(name), reason });
      else left++;
    };
    const declared = input.fields.get(name);
    if (!declared) { refuse('NOT_DECLARED'); continue; }
    if ('refused' in declared) { refuse(declared.refused); continue; }
    const field = declared;
    if (!input.turn) { refuse('NO_PLACE'); continue; }
    if (field.aboutPerson && input.keyTurn) { refuse('KEY_TURN_PERSONAL'); continue; }

    const answer = readFieldAnswer(field, raw, several);
    if ('refused' in answer) { refuse(answer.refused); continue; }
    let aboutUserId: string | null = null;
    if (field.aboutPerson) {
      if (answer.person !== null) {
        const named = input.memberHandles.get(answer.person.replace(/^@/, '').toLowerCase());
        if (!named) { refuse('NOT_IN_CHAT'); continue; }
        aboutUserId = named;
      } else {
        // One person and nothing to name: the value is about that person.
        const [only] = [...input.people.personIds];
        if (!only) { refuse('NO_PERSON'); continue; }
        aboutUserId = only;
      }
    }
    if (valueBytes(answer.value) > CHATBOT_VALUE_LIMITS.valueBytes) { refuse('OVER_LIMIT'); continue; }
    // PostgreSQL's jsonb holds no NUL character, so a value with one could only be refused by the database (BLIND delta
    // on #9482, F2): it is not saved, and said so, before any write.
    if (holdsNul(answer.value)) { refuse('NOT_STORED'); continue; }
    if (writes.length >= CHATBOT_VALUE_LIMITS.valuesPerTurn) { refuse('OVER_LIMIT'); continue; }
    if (answer.item !== null && answer.item !== 'new' && !isItemKey(answer.item)) { refuse('INVENTED_ITEM_KEY'); continue; }

    const placed = chatbotValueTurnPlace(input.turn, { scope: field.scope, aboutUserId, shared: field.shared }, input.people.memberIds);
    if ('refused' in placed) {
      // A turn's place refusals are all reasons the record knows; one that is not is a fault, not a value to report.
      if (!isUnsavedReason(placed.refused)) throw new Error(`chatbot value place refusal ${placed.refused} is not an unsaved reason`);
      refuse(placed.refused);
      continue;
    }
    writes.push({
      name,
      write: {
        place: placed.place,
        key: field.key,
        store: field.store,
        item: field.store === 'list' ? answer.item : null,
        value: answer.value,
        chat: { channelId: input.turn.channelId, keptMemoryId: input.turn.keptMemoryId },
        writer: input.writer,
      },
    });
  }

  // The locks in their own savepoint too (BLIND P2 on #9482 at 8fdd9299): a deadlock or lock timeout while taking them is
  // undone alone, every planned value is reported NOT_STORED, and the message still commits.
  await tx.$executeRaw`SAVEPOINT chatbot_value_locks`;
  try {
    await lockChatbotValueNames(tx, writes.flatMap(w => chatbotValueLockNames(w.write)));
    await tx.$executeRaw`RELEASE SAVEPOINT chatbot_value_locks`;
  } catch (e) {
    const code = storeRefusalCode(e) ?? lockRefusalCode(e);
    if (code === null) throw e;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT chatbot_value_locks`;
    await tx.$executeRaw`RELEASE SAVEPOINT chatbot_value_locks`;
    console.warn(JSON.stringify({ event: 'chatbot_value.not_stored', code, at: 'locks' }));
    for (const { name } of writes) {
      if (unsaved.length < UNSAVED_RECORD_LIMIT) unsaved.push({ field: recordedName(name), reason: 'NOT_STORED' });
      else left++;
    }
    writes.length = 0;
  }
  for (const { name, write } of writes) {
    const refuse = (reason: UnsavedReason) => {
      if (unsaved.length < UNSAVED_RECORD_LIMIT) unsaved.push({ field: recordedName(name), reason });
      else left++;
    };
    // Each value in its own savepoint: a write the store cannot make is undone alone, and the message still commits.
    await tx.$executeRaw`SAVEPOINT chatbot_value`;
    let result: Awaited<ReturnType<typeof saveChatbotValueInTurn>>;
    try {
      result = await saveChatbotValueInTurn(tx, write, input.sealingFor);
    } catch (e) {
      const code = storeRefusalCode(e);
      if (code === null) throw e;
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT chatbot_value`;
      await tx.$executeRaw`RELEASE SAVEPOINT chatbot_value`;
      // The code only: an error's message can carry the value.
      console.warn(JSON.stringify({ event: 'chatbot_value.not_stored', code }));
      refuse('NOT_STORED');
      continue;
    }
    await tx.$executeRaw`RELEASE SAVEPOINT chatbot_value`;
    if ('refused' in result) { refuse(result.refused); continue; }
    saved++;
  }
  if (left > 0) unsaved.push({ field: `(${left} more)`, reason: 'OVER_LIMIT' });
  return { saved, unsaved };
}
