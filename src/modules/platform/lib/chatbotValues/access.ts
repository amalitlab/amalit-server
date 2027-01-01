/**
 * amalit-server#6332 Slice A: the ONE rule for who may read and write a chatbot's saved values (`chatbot_values`,
 * hrn:node:hadronmemory.com:specs:cor:cht:010:02, section "Where the chatbot's data is filed"; D-2026-12-13-004). Every
 * reader and every writer of the table goes through this file and `store.ts`; no other production file names the table
 * (`chatbotValueOnlyDoor6332.test.ts` scans for it).
 *
 * It is built only from checks that exist: is the caller in the App (`isAppParticipant`), may the caller read the memory a
 * chat or a value is kept in (`accessibleMemoryIdsAmong`, the shared memory gate; a chat has no ACL of its own,
 * `cor:acl:030:01`, so reading a chat is reading its memory), and is the caller this person.
 *
 * READS, by principal:
 *  - **A person in the App** (`caller`): the `app.` and `task.` values, the `channel.` values of every chat whose memory
 *    they may read, shared values about anyone and their own values, shared or not.
 *  - **A manager** of the App or its organization is a `caller` too: `isAppParticipant` admits the organization's members
 *    at CONTRIBUTOR and up and the platform's admins, so a manager reads what a person in the App reads, and never what
 *    another person has not shared (the person rule below has no manager arm).
 *  - **A worker in a session on a host** is a `caller` whose context carries the session credential: it reads what its
 *    holder may read, bounded by the credential as `isAppParticipant` and the memory gate bound it. It writes nothing.
 *  - **A value kept with a memory** (`memoryId` set: a chat outside the App's shared memory) is read by whoever may read
 *    that memory, INSTEAD of by being in the App; a value about a person that is not shared is still read only by that
 *    person (QOK A, Holger 2026-12-16), in a group memory and a shared personal memory too.
 *  - **A person outside the App** reads nothing of the App; nobody reads another App's values.
 *  - **The App with its key** (`appKey`) reads every value of its own App except what is kept with a private memory.
 *    "Not shared" holds against other people and managers, not against the App itself. Its door is Slice C.
 *  - **An Agent in its turn** (`turn`) reads the values its chat can reach: the App's `app.` values, the task's, this
 *    chat's, and the values about the turn's person kept where the chat keeps them. A value about that person that is not
 *    shared only when that person is alone in the chat (D-2026-12-13-006: everyone there reads the reply). Who counts as
 *    being in the chat is decided by the turn (A2, "Restated after the gate", 2), not here.
 *
 * WRITES: an Agent in its turn, what its stage says to save, at a place this function derives from the chat; the App with
 * its key, what it may read (Slice C's door); **nobody by hand**: a person, a manager and a host worker are refused.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { accessibleMemoryIdsAmong } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from '../auth/appParticipantRead.js';

/** Matches no row. Every refusal of a read answers this, never an error: a reader cannot tell "none" from "not yours". */
export const NO_CHATBOT_VALUES: Prisma.ChatbotValueWhereInput = { id: { in: [] } };

/** What a turn knows about its chat, from the chat's Channel and memory. Built by the turn (A2/A3), never by a client. */
export interface ChatbotValueTurn {
  /** The App of the chat's memory (`Channel.memoryId -> Memory.appId`). */
  appId: string;
  /** The chat's Channel (`channelOfChatRoot`). */
  channelId: string;
  /** The chat's memory when it is NOT the App's shared memory (a group, personal or private memory); null when it is. */
  keptMemoryId: string | null;
  /** The task the chat belongs to. Always null until #6854 adds the Channel's task link. */
  taskId: string | null;
  /** The person whose turn this is, null when there is none (a visitor). In an App key's turn, the person it was admitted for (A5). */
  personId: string | null;
  /** Whether `personId` is the only person in the chat (the turn decides who counts). */
  personAlone: boolean;
}

/**
 * A turn as it reads (A3): the same, except that a chat's start reads before its Channel exists, so `channelId` may be null
 * there (no `channel.` value can exist yet). A turn that saves always has its Channel (`ChatbotValueTurn`).
 */
export type ChatbotValueReadTurn = Omit<ChatbotValueTurn, 'channelId'> & { channelId: string | null };

export type ChatbotValueReader =
  /** A person, a manager or a host worker: the request's own context says which. */
  | { kind: 'caller'; ctx: Context; appId: string }
  /** The App with its key: `appId` is the key's own App (`appKeyTenant`), never one the caller names. */
  | { kind: 'appKey'; appId: string }
  /** An Agent in its turn. */
  | { kind: 'turn'; turn: ChatbotValueReadTurn };

/**
 * The rows `reader` may read, as a filter on `chatbot_values`. A refusal is {@link NO_CHATBOT_VALUES}. The caller adds
 * its own narrowing (a key, a place) beside this filter, never instead of it (`store.ts`).
 */
export async function chatbotValueReadFilter(reader: ChatbotValueReader): Promise<Prisma.ChatbotValueWhereInput> {
  switch (reader.kind) {
    case 'appKey':
      return {
        appId: reader.appId,
        // Never what is kept with a private memory: the App's key never reaches one. The second arm is defence in depth:
        // a chat in a private memory keeps its values with that memory, so its `memoryId` already says private.
        NOT: [{ memory: { class: 'private' } }, { channel: { memory: { class: 'private' } } }],
      };
    case 'turn':
      return turnReadFilter(reader.turn);
    case 'caller':
      return callerReadFilter(reader.ctx, reader.appId);
  }
}

function turnReadFilter(turn: ChatbotValueReadTurn): Prisma.ChatbotValueWhereInput {
  const places: Prisma.ChatbotValueWhereInput[] = [
    // `app.x`: always the App's own, whichever memory the chat is in (item 3: read there, never saved there).
    { scope: 'APP', memoryId: null, userId: null },
  ];
  if (turn.channelId) places.push({ scope: 'CHANNEL', channelId: turn.channelId, userId: null });
  if (turn.taskId && turn.keptMemoryId === null) places.push({ scope: 'TASK', taskId: turn.taskId, userId: null });
  if (turn.personId) {
    const personPlaces: Prisma.ChatbotValueWhereInput[] = [
      // `user.x`: kept with the chat's memory outside the App's shared memory, else the App's (never mixed, item 3).
      { scope: 'APP', memoryId: turn.keptMemoryId },
    ];
    if (turn.channelId) personPlaces.push({ scope: 'CHANNEL', channelId: turn.channelId });
    if (turn.taskId && turn.keptMemoryId === null) personPlaces.push({ scope: 'TASK', taskId: turn.taskId });
    places.push({
      userId: turn.personId,
      // A value that is not shared reaches the model only when its person is alone in the chat.
      ...(turn.personAlone ? {} : { shared: true }),
      OR: personPlaces,
    });
  }
  return { appId: turn.appId, OR: places };
}

async function callerReadFilter(ctx: Context, appId: string): Promise<Prisma.ChatbotValueWhereInput> {
  // A caller with no person (an App key, a run, an anonymous request) is not a person in the App. The App's key has its own
  // principal; a run reads through its turn.
  if (!ctx.userId) return NO_CHATBOT_VALUES;
  const app = await ctx.db.app.findFirst({
    where: { id: appId, deletedAt: null },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  if (!app) return NO_CHATBOT_VALUES;
  const inApp = await isAppParticipant(ctx, app);

  // The memories this App's values are kept in or chat in, asked of the shared gate: "of these, which may the caller read?"
  const candidates = await ctx.db.chatbotValue.findMany({
    where: { appId, OR: [{ memoryId: { not: null } }, { channelId: { not: null } }] },
    distinct: ['memoryId', 'channelId'],
    select: { memoryId: true, channel: { select: { memoryId: true } } },
  });
  const asked = new Set<string>();
  for (const row of candidates) {
    if (row.memoryId) asked.add(row.memoryId);
    if (row.channel) asked.add(row.channel.memoryId);
  }
  const readable = [...(await accessibleMemoryIdsAmong(ctx, asked))];

  const places: Prisma.ChatbotValueWhereInput[] = [
    // Kept with a memory: that memory's readers, instead of being in the App.
    { memoryId: { in: readable } },
  ];
  if (inApp) {
    // The App's own values (`app.`, `task.`, `user.` in the whole App), for a person in the App.
    places.push({ memoryId: null, channelId: null });
    // A chat in the App's shared memory: its `channel.` values, for whoever may read that chat.
    places.push({ memoryId: null, channel: { memoryId: { in: readable } } });
  }
  return {
    appId,
    OR: places,
    // About a person: shared, or the reader's own. There is no manager arm.
    AND: [{ OR: [{ userId: null }, { shared: true }, { userId: ctx.userId }] }],
  };
}

/** Why a value cannot be saved (item 6). The record of a turn holds the field name and this, never the value. */
export type ChatbotValueRefusal =
  /** A person, a manager or a host worker: nobody writes by hand (item 4). */
  | 'NO_HAND_WRITE'
  /** A `task.` value in a chat with no task (every chat until #6854). */
  | 'NO_TASK'
  /** An `app.` value in a chat outside the App's shared memory: read there, never saved there (item 3). */
  | 'APP_OUTSIDE_SHARED_MEMORY'
  /** A `task.` value in a chat outside the App's shared memory: only a chat in it can belong to a task (item 3). */
  | 'TASK_OUTSIDE_SHARED_MEMORY'
  /** A value about someone who is not a person member of the chat (item 5). */
  | 'NOT_IN_CHAT'
  /** A value that is not shared, about someone other than the person whose words the turn holds (item 5). */
  | 'NOT_OWN_WORDS'
  /** A value about a person in a turn with no person (a visitor saves `channel.` values only, item 15, Proposed). */
  | 'NO_PERSON'
  /** The App's key, for another App's value. */
  | 'OTHER_APP'
  /** The App's key, for a value kept with a private memory. */
  | 'PRIVATE_MEMORY';

/** A value a turn asks to save, before it has a place: its word, and the person it is about with that field's setting. */
export interface ChatbotValueTurnTarget {
  scope: 'APP' | 'TASK' | 'CHANNEL';
  /** The person the value is about (already resolved from a handle to an account id), or null. */
  aboutUserId: string | null;
  /** The field's share setting; only a value about a person has one. */
  shared: boolean;
}

/** The place a value is written to: exactly the columns of `uq_chatbot_values_place` but the key and item key. */
export interface ChatbotValuePlace {
  appId: string;
  scope: 'APP' | 'TASK' | 'CHANNEL';
  taskId: string | null;
  channelId: string | null;
  memoryId: string | null;
  userId: string | null;
  shared: boolean | null;
}

/**
 * Where an Agent in its turn may save a value, or why it may not (item 3, 5, 6). The place is derived from the chat, never
 * taken from the model or the client: the App is the chat's, a value in a chat outside the App's shared memory is kept with
 * that memory, and a value about a person names a person member of the chat.
 *
 * `personMemberIds` are the chat's person members (`ChannelMember` rows with a `userId`). A value about a person is accepted
 * only for one of them. A value that is NOT shared is accepted only about the turn's own person: it is saved only from that
 * person's own words in that turn.
 */
export function chatbotValueTurnPlace(
  turn: ChatbotValueTurn,
  target: ChatbotValueTurnTarget,
  personMemberIds: ReadonlySet<string>,
): { place: ChatbotValuePlace } | { refused: ChatbotValueRefusal } {
  const kept = turn.keptMemoryId;
  if (target.scope === 'TASK') {
    if (kept !== null) return { refused: 'TASK_OUTSIDE_SHARED_MEMORY' };
    if (!turn.taskId) return { refused: 'NO_TASK' };
  }
  if (target.aboutUserId === null) {
    if (target.scope === 'APP' && kept !== null) return { refused: 'APP_OUTSIDE_SHARED_MEMORY' };
  } else {
    if (!turn.personId) return { refused: 'NO_PERSON' };
    if (!personMemberIds.has(target.aboutUserId)) return { refused: 'NOT_IN_CHAT' };
    if (!target.shared && target.aboutUserId !== turn.personId) return { refused: 'NOT_OWN_WORDS' };
  }
  const about = target.aboutUserId;
  return {
    place: {
      appId: turn.appId,
      scope: target.scope,
      taskId: target.scope === 'TASK' ? turn.taskId : null,
      channelId: target.scope === 'CHANNEL' ? turn.channelId : null,
      memoryId: target.scope === 'TASK' ? null : kept,
      userId: about,
      shared: about === null ? null : target.shared,
    },
  };
}

/**
 * Whether the App with its key may write a value at `place` (item 4: what it may read). Slice C builds the door; the rule
 * is here so it is the same rule. `placeMemoryClass` is the class of the memory the value is kept with, null when none.
 */
export function chatbotValueAppKeyMayWrite(
  keyAppId: string,
  place: Pick<ChatbotValuePlace, 'appId'>,
  placeMemoryClass: string | null,
): { ok: true } | { refused: ChatbotValueRefusal } {
  if (place.appId !== keyAppId) return { refused: 'OTHER_APP' };
  if (placeMemoryClass === 'private') return { refused: 'PRIVATE_MEMORY' };
  return { ok: true };
}

/** A person, a manager or a host worker writes nothing (item 4: no portal edit form, no worker on a host, for now). */
export function chatbotValueCallerMayWrite(): { refused: 'NO_HAND_WRITE' } {
  return { refused: 'NO_HAND_WRITE' };
}
