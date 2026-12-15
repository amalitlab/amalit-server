/**
 * #6153: for a test that empties `core`'s register and puts back only the slots it needs: the fillers of the five
 * required slots of what a module above writes inside `core`'s memory doors (`core/needs.ts`), as they are now, and a
 * function that provides them again after the register was emptied. Read them BEFORE `clearForTests()`. It keeps the
 * required record of who acts on an `app` row (`appRowActs`) and the required check of a memory's Git fields
 * (`memoryGitFields`) too, each under the name it was provided with, so that a test about another slot still sees every
 * required slot but its own filled.
 */
import { coreNeeds } from '../../modules/core/needs.js';

export const MEMORY_CHANGE_SLOTS = [
  'memoryEncryptedOnPromotion', 'memoryNodeEncrypted', 'memoryEncryptionHeldBack', 'beforeMemoryVisibilityChange', 'memoryVisibilityChanged',
] as const;

export function keptMemoryChangeFillers(): () => void {
  const promotion = coreNeeds.use('memoryEncryptedOnPromotion');
  const node = coreNeeds.use('memoryNodeEncrypted');
  const heldBack = coreNeeds.use('memoryEncryptionHeldBack');
  const before = coreNeeds.use('beforeMemoryVisibilityChange');
  const changed = coreNeeds.use('memoryVisibilityChanged');
  const acts = coreNeeds.use('appRowActs');
  const actsProvider = coreNeeds.providers().appRowActs[0]!;
  const gitFields = coreNeeds.use('memoryGitFields');
  const gitFieldsProvider = coreNeeds.providers().memoryGitFields[0]!;
  const agentListsTask = coreNeeds.use('agentListsTask');
  return () => {
    coreNeeds.provide('agentListsTask', 'platform', agentListsTask);
    coreNeeds.provide('appRowActs', actsProvider, acts);
    coreNeeds.provide('memoryGitFields', gitFieldsProvider, gitFields);
    coreNeeds.provide('memoryEncryptedOnPromotion', 'platform', promotion);
    coreNeeds.provide('memoryNodeEncrypted', 'platform', node);
    coreNeeds.provide('memoryEncryptionHeldBack', 'platform', heldBack);
    coreNeeds.provide('beforeMemoryVisibilityChange', 'platform', before);
    coreNeeds.provide('memoryVisibilityChanged', 'platform', changed);
  };
}
