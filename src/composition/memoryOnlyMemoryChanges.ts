/**
 * #6153: the fillers a server composed WITHOUT `platform` would provide for `core`'s slots of a memory's encryption and
 * visibility change (`core/needs.ts`, "What a module above writes inside `core`'s memory doors"). Not wired into the
 * full server: `hooks.ts` fills the slots with `platform`'s functions and never imports this file. It exists so that the
 * answer of a memory-only server is written down, typed against the same slots, and exercised by a test
 * (`test/coreMemoryChangeHooks6153.test.ts`).
 *
 * A memory-only server has no rows of a module above in a memory: no chat state, no stored answers, no Agent links. So
 * each filler does nothing, on purpose: it holds nothing back, rewrites nothing, and refuses nothing. The slots are
 * required, so a composition that left them empty would not start; this says instead that there is nothing to do.
 */
import type { CoreNeeds } from '../modules/core/needs.js';

const NOTHING_HELD_BACK: ReadonlySet<string> = new Set();

/** No row of a module above in the promoted memory: nothing to convert, nothing held back. */
export const memoryOnlyEncryptedOnPromotion: CoreNeeds['memoryEncryptedOnPromotion'] = async () => NOTHING_HELD_BACK;

/** No row of a module above beside the node: nothing converted, nothing held back. */
export const memoryOnlyNodeEncrypted: CoreNeeds['memoryNodeEncrypted'] = async () => ({ heldBack: false, converted: false });

/** No chatbot value without `platform`: nothing sealed, nothing held back. */
export const memoryOnlyRowsEncrypted: CoreNeeds['memoryRowsEncrypted'] = async () => 0;

/** Never asked (nothing is ever held back here). Were it asked, it would return, and `core` would throw its own error. */
export const memoryOnlyEncryptionHeldBack: CoreNeeds['memoryEncryptionHeldBack'] = () => {};

/** No Agent refers to a memory: every visibility change is admitted. */
export const memoryOnlyBeforeVisibilityChange: CoreNeeds['beforeMemoryVisibilityChange'] = async () => {};

/** Nothing to re-check and nothing to revoke. */
export const memoryOnlyVisibilityChanged: CoreNeeds['memoryVisibilityChanged'] = async () => {};

/**
 * #8892: `channelsOfMemory` on a server with no module above `core`. It has no Channel writer (Channels are
 * `platform`'s), so every memory has none: nothing to delete, move or copy, and no member to refuse.
 */
export const memoryOnlyChannelsOfMemory: ReturnType<CoreNeeds['channelsOfMemory']> = {
  softDeleteAll: async () => [],
  live: async () => [],
  personMemberOtherThan: async () => null,
  rehome: async () => {},
  chatsHoldingValues: async () => 0,
  copyForClone: async () => 0,
};
