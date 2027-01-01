/**
 * amalit-server#6332 A2: a chat turn's part in the chatbot's saved values, for the chat resolvers. The turn is the only
 * surface that writes them in Slice A (acceptance 18): what its stage declares, at the place the words name, saved through
 * the values' door (`chatbotValues/store.ts`, whose places `chatbotValues/access.ts` decides). Nobody writes by hand, so no
 * GraphQL or MCP type names the store (`chatbotValueOnlyDoor6332.test.ts`); the resolvers reach it only through this file.
 *
 * Four things a turn needs:
 * - the fields its stage declares, parsed into words (`turnFieldsOf`);
 * - what the model is shown: whom it may name and a list's item keys (`turnToolContext`);
 * - saving what the model returned, in the assistant message's transaction (`saveTurnValuesOfChat`);
 * - (A3) the values its prompt and its conditions name, for `core`'s four words (`turnValueWords`, `startValueWords`).
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import type { ValueWordsReader } from '../../core/lib/valueWords.js';
import { decryptNodeFields } from '../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../core/lib/sessionKeyCache.js';
import { channelOfChatRoot, seatedWorkerId } from './chatChannel.js';
import type { ChatbotValueReadTurn, ChatbotValueTurn } from './chatbotValues/access.js';
import { chatbotValueTurnPlace } from './chatbotValues/access.js';
import {
  defaultWord, fieldToolProperty, parseTurnField,
  type ExtractionFieldEntry, type FieldContext, type TurnField, type UnsavedValue,
} from './chatbotValues/fields.js';
import { chatbotValueListKeys, readTurnValueWords, sealChatbotValue, type ChatbotValueSealing } from './chatbotValues/store.js';
import { chatPeople, personAlone, severalPeople, type ChatPeople } from './chatbotValues/turnPeople.js';
import { saveTurnValues } from './chatbotValues/turnSave.js';

export { fieldToolProperty, type FieldContext, type TurnField, type UnsavedValue };
export { UNSAVED_REASONS } from './chatbotValues/fields.js';

type Db = Prisma.TransactionClient;

/** A stage's fields by name. A declared name that cannot be saved carries its reason, so the turn reports it. */
export type TurnFields = Map<string, TurnField | { refused: 'UNKNOWN_WORD' | 'BAD_KEY' }>;

/**
 * Parse the merged spec (agent, conversation, stage; the stage wins, by full name). A bare field takes the stage's
 * `valueDefault`, else the conversation's, else `channel` (item 2, Proposed).
 */
export function turnFieldsOf(entries: readonly ExtractionFieldEntry[], stageData: Record<string, unknown> | null, convData: Record<string, unknown> | null): TurnFields {
  const bare = defaultWord(stageData?.valueDefault, convData?.valueDefault);
  const fields: TurnFields = new Map();
  for (const entry of entries) {
    if (typeof entry?.field !== 'string') continue;
    const parsed = parseTurnField(entry, bare);
    fields.set(parsed.name, 'refused' in parsed ? { refused: parsed.refused } : parsed);
  }
  return fields;
}

/** The chat as a turn sees it: null when it has no App or no live Channel, so nothing can be saved. */
async function chatTurnOf(db: Db, chat: { id: string; memoryId: string }, personId: string | null, people: ChatPeople): Promise<ChatbotValueTurn | null> {
  const memory = await db.memory.findUnique({ where: { id: chat.memoryId }, select: { id: true, appId: true, class: true } });
  if (!memory?.appId) return null;
  const channel = await channelOfChatRoot(db, chat.id);
  if (!channel || channel.deletedAt) return null;
  return {
    appId: memory.appId,
    channelId: channel.id,
    // The App's shared memory is any app-class memory of the App; a value in a chat anywhere else is kept with that memory.
    keptMemoryId: memory.class === 'app' ? null : memory.id,
    // #6854 adds the Channel's task link; until then every `task.` value is "no task".
    taskId: null,
    personId,
    personAlone: personAlone(people, personId),
  };
}

async function memberHandles(db: Db, memberIds: ReadonlySet<string>): Promise<Map<string, string>> {
  if (memberIds.size === 0) return new Map();
  const users = await db.user.findMany({ where: { id: { in: [...memberIds] } }, select: { id: true, handle: true } });
  return new Map(users.map(u => [u.handle.toLowerCase(), u.id]));
}

/** The handles of the given writers (account ids), for marking each message of a chat of several with its writer. */
export async function writerHandles(db: Pick<Db, 'user'>, writerIds: ReadonlyArray<unknown>): Promise<Map<string, string>> {
  const ids = [...new Set(writerIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return new Map();
  const users = await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, handle: true } });
  return new Map(users.map(u => [u.id, u.handle]));
}

export interface TurnChat {
  id: string;
  memoryId: string;
  loc: string;
}

export interface TurnWho {
  /** The person whose words the turn holds as their writer; null for a visitor and for a turn an App key takes. */
  speakerId: string | null;
  /** The person this turn's App key was admitted for (`admitAppKeyChatTurn`), never a mark read from a stored message. */
  admittedForUserId: string | null;
  /**
   * The turn's person, for its save, its prompt, its tool context and its routing alike: the speaker, or in a turn an App
   * key takes the person the key was admitted for in this turn (#6332 A5; QAOH, Holger 2026-12-29: the person's own words).
   */
  personId: string | null;
}

/**
 * #6332 A3: the turn's person, derived once per turn for its save, its prompt, its tool context and its routing alike, so
 * the same turn never reads as two people: the signed-in sender; in a turn an App key takes, the person the key was
 * admitted for (A5, QAOH), whatever the request's user says. The writer of what it saves stays the speaker: nobody, in a
 * key's turn (the platform wrote it, #914).
 */
export function turnWhoOf(userId: string | null | undefined, sentByApp: { forUserId?: string | null } | null): TurnWho {
  const speakerId = sentByApp ? null : userId ?? null;
  const admittedForUserId = sentByApp?.forUserId ?? null;
  return { speakerId, admittedForUserId, personId: sentByApp ? admittedForUserId : speakerId };
}

/**
 * What the model is shown for the stage's fields: the handles of the chat's people when there is more than one and the
 * stage declares a field about a person (with one there is nothing to name), and each list's item keys, read through the
 * turn's own access.
 */
export async function turnToolContext(db: Db, chat: TurnChat, who: TurnWho, fields: TurnFields): Promise<{
  fieldContext: (field: TurnField) => FieldContext;
  /** Present only when the chat has more than one person: its members by handle, for the prompt. */
  memberHandleList: string[] | null;
}> {
  const channel = await channelOfChatRoot(db, chat.id);
  const people = await chatPeople(db, { memoryId: chat.memoryId, loc: chat.loc, channelId: channel?.id ?? null }, who);
  // Only a stage that declares a field about a person needs whom to name: any other turn's prompt is left as it was.
  const namesPeople = [...fields.values()].some(field => !('refused' in field) && field.aboutPerson);
  const handles = namesPeople && severalPeople(people) ? [...(await memberHandles(db, people.memberIds)).keys()].sort() : null;
  const turn = await chatTurnOf(db, chat, who.personId, people);
  const lists: Array<{ name: string; place: NonNullable<ReturnType<typeof listPlace>>; key: string }> = [];
  for (const field of fields.values()) {
    if ('refused' in field || field.store !== 'list' || !turn) continue;
    // A list about a person is shown for the turn's own person only; the others are named, never browsed.
    const place = listPlace(turn, field, people);
    if (place) lists.push({ name: field.name, place, key: field.key });
  }
  const itemKeys = turn ? await chatbotValueListKeys(db, turn, lists) : new Map<string, string[]>();
  return {
    fieldContext: field => ({ handles: field.aboutPerson ? handles : null, itemKeys: itemKeys.get(field.name) ?? [] }),
    memberHandleList: handles,
  };
}

function listPlace(turn: ChatbotValueTurn, field: TurnField, people: ChatPeople) {
  const aboutUserId = field.aboutPerson ? turn.personId : null;
  if (field.aboutPerson && !aboutUserId) return null;
  const placed = chatbotValueTurnPlace(turn, { scope: field.scope, aboutUserId, shared: field.shared }, people.memberIds);
  return 'place' in placed ? placed.place : null;
}

/** The node-style envelope under the memory's open key; `'locked'` when the key is not open in this process. */
export function chatbotValueSealingFor(memoryId: string): ChatbotValueSealing | 'locked' {
  const key = sessionKeyCache.getByMemoryId(memoryId);
  if (!key) return 'locked';
  const memory = { id: memoryId, isEncrypted: true };
  return {
    // The rows pass's envelope (BLIND N2 on #9777): every shape, a JSON null included, so a row marked sealed always holds one.
    seal: value => sealChatbotValue(value, key),
    open: stored => decryptNodeFields({ data: stored }, memory).data,
  };
}

/**
 * #6332 A3: the reader of a turn's values, for its prompt (`compileTemplate`) and its conditions (`evaluateEdgeCondition`).
 * It reads only what they name, through the turn's own access (the Agent in its turn, `access.ts`): a value about the
 * turn's person that is not shared only when that person is alone in the chat, by the same count of who is in it as the
 * save (`turnPeople.ts`). Who the turn's person is follows the save too (`TurnWho.personId`). The chat is looked up once, on the first read, and a chat with no App or no live Channel reads nothing.
 */
export function turnValueWords(db: Db, chat: TurnChat, who: TurnWho): ValueWordsReader {
  let turn: Promise<ChatbotValueTurn | null> | null = null;
  return async refs => {
    turn ??= (async () => {
      const channel = await channelOfChatRoot(db, chat.id);
      const people = await chatPeople(db, { memoryId: chat.memoryId, loc: chat.loc, channelId: channel?.id ?? null }, who);
      return chatTurnOf(db, chat, who.personId, people);
    })();
    const resolved = await turn;
    return resolved ? readTurnValueWords(db, resolved, refs, chatbotValueSealingFor) : {};
  };
}

/** Who starts a chat and for whom, derived once per start for its entry conditions and its first prompt alike. */
export interface ChatStarter {
  /** The person starting it; null for an App key and for a visitor. */
  starterId: string | null;
  /** The person the chat is started for (the App key's acting user, or the starter). */
  memberId: string | null;
}

/**
 * #6332 A3: the reader for a chat's start (its entry conditions and its first prompt), before the chat and its Channel
 * exist: the App's values and the starter's own. The chat will have one person, the one it is started for, so a value the
 * starter has not shared is read only when the starter is that person. No `channel.` value exists yet; `task.` is empty
 * until #6854.
 *
 * The entry conditions are judged before the start provisions its home, so `memoryId` may still be null there while the
 * prompt, after it, names the made memory. Both read the same values: a shared start keeps the person's values with the
 * App whichever holding it lands in, and a personal or private memory still to be made keeps none yet, so only the App's
 * are read for it.
 */
export function startValueWords(db: Db, start: ChatStarter & {
  /** The App the start belongs to. */
  appId: string | null;
  /** The chat's home when it exists; null when the start has yet to make it. */
  memoryId: string | null;
  /** Whether the chat goes in the App's shared memory. */
  shared: boolean;
}): ValueWordsReader {
  let turn: Promise<ChatbotValueReadTurn | null> | null = null;
  return async refs => {
    turn ??= (async () => {
      let appId = start.appId;
      // undefined: a home still to be made, which keeps no person value yet.
      let keptMemoryId: string | null | undefined = start.shared ? null : undefined;
      if (start.memoryId) {
        const memory = await db.memory.findUnique({ where: { id: start.memoryId }, select: { id: true, appId: true, class: true } });
        if (!memory?.appId) return null;
        appId = memory.appId;
        keptMemoryId = memory.class === 'app' ? null : memory.id;
      }
      if (!appId) return null;
      const personId = keptMemoryId === undefined ? null : start.starterId;
      return {
        appId,
        channelId: null,
        keptMemoryId: keptMemoryId ?? null,
        taskId: null,
        personId,
        personAlone: personId !== null && start.memberId === personId,
      };
    })();
    const resolved = await turn;
    return resolved ? readTurnValueWords(db, resolved, refs, chatbotValueSealingFor) : {};
  };
}

/**
 * Save what the model returned under `data`, in the caller's transaction (the assistant message's, under the chat lock).
 * Answers how many values were saved and, for each that was not, its field name and reason (never the value).
 */
export async function saveTurnValuesOfChat(tx: Db, input: {
  chat: TurnChat;
  who: TurnWho;
  /** The Agent whose turn it is, when the turn resolved one. */
  agentId: string | null;
  fields: TurnFields;
  data: Record<string, unknown>;
}): Promise<{ saved: number; unsaved: UnsavedValue[] }> {
  const channel = await channelOfChatRoot(tx, input.chat.id);
  const people = await chatPeople(tx, { memoryId: input.chat.memoryId, loc: input.chat.loc, channelId: channel?.id ?? null }, input.who);
  // #6332 A5 (QAOH): an unshared value is saved for the turn's person and for nobody else (`chatbotValueTurnPlace`:
  // NOT_OWN_WORDS); in a key's turn that is the person the key was admitted for in this turn (`turnWhoOf`).
  const turn = await chatTurnOf(tx, input.chat, input.who.personId, people);
  const workerId = turn && input.agentId ? await seatedWorkerId(tx, input.agentId, turn.appId) : null;
  return saveTurnValues(tx, {
    turn,
    people,
    memberHandles: await memberHandles(tx, people.memberIds),
    fields: input.fields,
    data: input.data,
    writer: { agentId: input.agentId, workerId, userId: input.who.speakerId },
    sealingFor: chatbotValueSealingFor,
  });
}
