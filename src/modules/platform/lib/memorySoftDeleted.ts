/**
 * `platform`'s answer to `core`'s slot `afterMemorySoftDeleted`: a door of `core`'s wrote a memory's tombstone
 * (`deleteMemory`, a merge that deletes its source), in that transaction. What `platform` keeps to the memory goes with it:
 * - the Agents' links to it (#8736);
 * - #6332 A5 (item 13; QAOG): the chatbot values kept with it and those of its chats. A merge moved its live chats' values
 *   with them, so the ones left here are the values kept with the memory itself; `deleteMemory` already removed them with
 *   its Channels (`channelsOfMemory.softDeleteAll`), so there this finds none.
 * The production composition and the platform test fill both provide this one function, so the two cannot drift.
 */
import type { Prisma } from '../../../generated/prisma/index.js';

export async function platformAfterMemorySoftDeleted(tx: Prisma.TransactionClient, { memoryId }: { memoryId: string }): Promise<void> {
  // Both loaded when asked: this file is filled at start (the store's graph under the test setup's fill,
  // coldImportGraph8004.test.ts; the links module as the fill has always loaded it).
  const { removeAgentLinksOfMemory } = await import('./agentMemoryLinkCascade.js');
  await removeAgentLinksOfMemory(tx, memoryId);
  const { deleteChatbotValuesOfMemory } = await import('./chatbotValues/store.js');
  await deleteChatbotValuesOfMemory(tx, memoryId);
}
