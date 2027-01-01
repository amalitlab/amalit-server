/**
 * amalit-server#6332 A2: who counts as being in a chat, for "alone" (D-2026-12-13-006) and "with one person there is
 * nothing to name" (item 5), until #8889 and #8891 are on main ("Restated after the gate", 2; Victor (a) to (c)):
 *
 * - every person member of the chat's Channel, removed ones included (someone who left keeps counting until #8889);
 * - every distinct writer (`Node.createdBy`) of the chat's messages, deleted messages included (a delete does not show
 *   the writer has left);
 * - the person a stored App-key message was sent for (`data.sentByApp.forUserId`). A stored mark can be forged by a
 *   participant, so it only ever ADDS a person; it never stands in for the speaker (Holger, QAOH);
 * - the turn's own speaker, and the person this turn's App key was admitted for;
 * - any other non-assistant message with no known writer counts as one more, unknown, person, so nobody is alone.
 *   The Agent's replies count for nobody.
 *
 * "Alone" is exactly one person and no unknown one. This set decides "alone" and whether a person must be named; whether a
 * value may be about someone is decided by the person MEMBERS only (`access.ts`, `chatbotValueTurnPlace`).
 */
import type { Prisma } from '../../../../generated/prisma/index.js';

export interface ChatPeople {
  /** The Channel's person members (removed included): the people a value may be about. */
  memberIds: Set<string>;
  /** Everyone known to be in the chat. */
  personIds: Set<string>;
  /** A message whose writer is not known. */
  unknownPerson: boolean;
}

export function personAlone(people: ChatPeople, personId: string | null): boolean {
  return personId !== null && !people.unknownPerson && people.personIds.size === 1 && people.personIds.has(personId);
}

/** More than one person, or someone unknown: a value about a person must name whom. */
export function severalPeople(people: ChatPeople): boolean {
  return people.unknownPerson || people.personIds.size > 1;
}

export async function chatPeople(
  db: Pick<Prisma.TransactionClient, 'channelMember' | '$queryRaw'>,
  chat: { memoryId: string; loc: string; channelId: string | null },
  turn: { speakerId: string | null; admittedForUserId: string | null },
): Promise<ChatPeople> {
  const memberIds = new Set<string>();
  if (chat.channelId) {
    const members = await db.channelMember.findMany({ where: { channelId: chat.channelId, userId: { not: null } }, select: { userId: true } });
    for (const m of members) if (m.userId) memberIds.add(m.userId);
  }
  const personIds = new Set<string>(memberIds);
  if (turn.speakerId) personIds.add(turn.speakerId);
  if (turn.admittedForUserId) personIds.add(turn.admittedForUserId);

  // The chat's messages, deleted ones included. An assistant message is known by its loc suffix as well as its role, so an
  // encrypted one (whose data cannot be read here) is still known; an encrypted message of nobody known stays unknown.
  const prefix = `${chat.loc}:messages:`;
  const writers = await db.$queryRaw<Array<{ created_by: string | null; for_user: string | null; assistant: boolean }>>`
    SELECT DISTINCT created_by,
           CASE WHEN created_by IS NULL THEN data->'sentByApp'->>'forUserId' END AS for_user,
           (created_by IS NULL AND (loc LIKE '%-assistant' OR data->>'role' = 'assistant')) AS assistant
      FROM nodes
     WHERE memory_id = ${chat.memoryId} AND starts_with(loc, ${prefix})`;
  let unknownPerson = false;
  for (const w of writers) {
    if (w.created_by) personIds.add(w.created_by);
    else if (w.assistant) continue;
    else if (w.for_user) personIds.add(w.for_user);
    else unknownPerson = true;
  }
  return { memberIds, personIds, unknownPerson };
}
