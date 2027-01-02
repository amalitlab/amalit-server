/**
 * amalit-server#9980 (QATX = a, Holger 2027-01-01; hrn:node:hadronmemory.com:specs:cor:cht:010:02): a merge of two memories of
 * different Apps is refused while a chat that would move holds saved values of its own. A value names the App whose chatbot
 * saved it, so moving the chat would hand it to another App, and restamping it would too. Nothing is moved, restamped or
 * deleted. A memory with no App counts as a different App from one with an App (gate condition 2: the values could not be
 * read there either); two memories with no App are one case, like two of one App.
 *
 * Raised twice: fail-fast by `mergeMemories` before anything commits, and authoritatively by `platform`'s
 * `channelsOfMemory.rehome`, inside the chat's own move, under the locks a value write takes. It carries the number of chats
 * only: never a value's name or content, a chat id or an App name (acceptance 2).
 */
import { GraphQLError } from 'graphql';

export const MERGE_CHAT_VALUES_OF_OTHER_APP = 'MERGE_CHAT_VALUES_OF_OTHER_APP';

/** Whether a merge from a memory of `sourceAppId` into one of `targetAppId` crosses Apps (null: no App). */
export function mergeCrossesApps(sourceAppId: string | null, targetAppId: string | null): boolean {
  return sourceAppId !== targetAppId;
}

export function mergeChatValuesOfOtherAppError(chats: number): GraphQLError {
  const them = chats === 1 ? '1 chat' : `${chats} chats`;
  return new GraphQLError(
    `mergeMemories refused: ${them} in the source memory ${chats === 1 ? 'holds' : 'hold'} data a chatbot saved for the ` +
      "source memory's App, and the target memory belongs to another App (or to none), so moving " +
      `${chats === 1 ? 'it' : 'them'} would give that data to another App. Nothing of it was moved. Merge into a memory of the same App, or delete ` +
      'such a chat first (its saved data goes with it).',
    { extensions: { code: MERGE_CHAT_VALUES_OF_OTHER_APP, chats } },
  );
}
