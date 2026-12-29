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
import { CHATBOT_VALUE_LIMITS, readFieldAnswer, valueBytes, isItemKey, type TurnField, type UnsavedReason, type UnsavedValue } from './fields.js';
import { saveChatbotValueInTurn, type ChatbotValueSealing } from './store.js';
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
  return name.length > 128 ? `${name.slice(0, 127)}…` : name;
}

export async function saveTurnValues(tx: Prisma.TransactionClient, input: TurnSaveInput): Promise<{ saved: number; unsaved: UnsavedValue[] }> {
  const unsaved: UnsavedValue[] = [];
  let saved = 0;
  const several = severalPeople(input.people);
  for (const [name, raw] of Object.entries(input.data)) {
    // Nothing said: nothing to save, and nothing to report.
    if (raw === null || raw === undefined) continue;
    const refuse = (reason: UnsavedReason) => unsaved.push({ field: recordedName(name), reason });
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
    if (saved >= CHATBOT_VALUE_LIMITS.valuesPerTurn) { refuse('OVER_LIMIT'); continue; }
    if (answer.item !== null && answer.item !== 'new' && !isItemKey(answer.item)) { refuse('INVENTED_ITEM_KEY'); continue; }

    const placed = chatbotValueTurnPlace(input.turn, { scope: field.scope, aboutUserId, shared: field.shared }, input.people.memberIds);
    if ('refused' in placed) { refuse(placed.refused as UnsavedReason); continue; }
    const result = await saveChatbotValueInTurn(tx, {
      place: placed.place,
      key: field.key,
      store: field.store,
      item: field.store === 'list' ? answer.item : null,
      value: answer.value,
      chat: { channelId: input.turn.channelId, keptMemoryId: input.turn.keptMemoryId },
      writer: input.writer,
    }, input.sealingFor);
    if ('refused' in result) { refuse(result.refused); continue; }
    saved++;
  }
  return { saved, unsaved };
}
