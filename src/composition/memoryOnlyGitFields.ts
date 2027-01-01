/**
 * #6153: the filler a server composed WITHOUT a Git integration would provide for `core`'s slot `memoryGitFields`
 * (`core/needs.ts`, "Which Git source and branches a memory may be given"). Not wired into the full server: `hooks.ts`
 * fills the slot with `tools/gh`'s check and never imports this file. It exists so that the answer of such a server is
 * written down, typed against the same slot, and exercised by a test (`test/memoryGitFields6153.test.ts`).
 *
 * The owner's ruling (Holger, 2026-12-13, "B"): on a server without the GitHub tool, setting a memory's Git address or
 * a branch is refused, because nothing there could use it and no unchecked value may be stored. So every value is
 * refused, `source` first, then `readBranch`, then `writeBranch`; clearing a field (`null`) or leaving it out is
 * admitted, so a memory can always be made or changed without them.
 */
import type { CoreNeeds, MemoryGitFieldRefusal } from '../modules/core/needs.js';

/** The words for the caller, by field. */
export const NO_GIT_INTEGRATION_MESSAGE = (field: MemoryGitFieldRefusal['field']): string =>
  `This server has no Git integration, so a memory cannot be given a ${field === 'source' ? 'git source' : field} here. `
  + `Leave ${field} out${field === 'source' ? ', or pass null for a memory with no git repository' : ''}.`;

/** The slot's filler a composition without a Git integration would provide. */
export const memoryOnlyGitFields: CoreNeeds['memoryGitFields'] = (fields) => {
  for (const field of ['source', 'readBranch', 'writeBranch'] as const) {
    if (fields[field] != null) return { field, message: NO_GIT_INTEGRATION_MESSAGE(field) };
  }
  return null;
};
