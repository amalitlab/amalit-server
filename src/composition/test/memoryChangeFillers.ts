/**
 * #6153: for a test that empties `core`'s register and puts back only the slots it needs: the fillers of the five
 * required slots of what a module above writes inside `core`'s memory doors (`core/needs.ts`), as they are now, and a
 * function that provides them again after the register was emptied. Read them BEFORE `clearForTests()`.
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
  return () => {
    coreNeeds.provide('memoryEncryptedOnPromotion', 'platform', promotion);
    coreNeeds.provide('memoryNodeEncrypted', 'platform', node);
    coreNeeds.provide('memoryEncryptionHeldBack', 'platform', heldBack);
    coreNeeds.provide('beforeMemoryVisibilityChange', 'platform', before);
    coreNeeds.provide('memoryVisibilityChanged', 'platform', changed);
  };
}
