/**
 * The answers a test at the `core` level (`fillerLevel.ts`) gives `core`'s required slots in place of the modules above
 * it: the memory-only fillers of `src/composition/memoryOnly*.ts`, provided as `memory-only` (hadron-server#6897).
 *
 * Not every required slot of `auth` and `core` has such a filler yet. {@link MEMORY_ONLY_GAPS} lists the ones that have
 * none: a test at this level that reads one fails with the register's own "slot is not filled" error, loudly, instead of
 * being answered by `platform`. A pin (`fillerLevel6897.test.ts`) holds the list, and slice 35 (#6899) closes it.
 */
import { coreNeeds } from '../../modules/core/needs.js';
import { memoryOnlyAccessRules } from '../memoryOnlyAccessRules.js';
import { memoryOnlyAppRowActs } from '../memoryOnlyAppRowActs.js';
import { memoryOnlyGitFields } from '../memoryOnlyGitFields.js';
import {
  memoryOnlyBeforeVisibilityChange,
  memoryOnlyEncryptedOnPromotion,
  memoryOnlyEncryptionHeldBack,
  memoryOnlyNodeEncrypted,
  memoryOnlyVisibilityChanged,
} from '../memoryOnlyMemoryChanges.js';

const MEMORY_ONLY = 'memory-only';

/** Fills the `core` slots a memory-only server answers itself. */
export function fillMemoryOnlyForTests(): void {
  coreNeeds.provide('memoryAccessRules', MEMORY_ONLY, memoryOnlyAccessRules);
  coreNeeds.provide('appRowActs', MEMORY_ONLY, memoryOnlyAppRowActs);
  coreNeeds.provide('memoryGitFields', MEMORY_ONLY, memoryOnlyGitFields);
  coreNeeds.provide('memoryEncryptedOnPromotion', MEMORY_ONLY, memoryOnlyEncryptedOnPromotion);
  coreNeeds.provide('memoryNodeEncrypted', MEMORY_ONLY, memoryOnlyNodeEncrypted);
  coreNeeds.provide('memoryEncryptionHeldBack', MEMORY_ONLY, memoryOnlyEncryptionHeldBack);
  coreNeeds.provide('beforeMemoryVisibilityChange', MEMORY_ONLY, memoryOnlyBeforeVisibilityChange);
  coreNeeds.provide('memoryVisibilityChanged', MEMORY_ONLY, memoryOnlyVisibilityChanged);
}
