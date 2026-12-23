/**
 * What `tools/gh` provides to `core`, for a test at the `all` level (hadron-server#6897, PR 3f): the effect slot
 * `nodesMoved` and the required slot `memoryGitFields`, under the composition's names (`src/composition/hooks.ts`). A
 * filler belongs to the module that PROVIDES it. `tools/gh` imports `core` and below, so this file imports no module above
 * `core`.
 *
 * **Order:** `fillAboveCore.ts` calls `fillGhForTests()` after analytics'. No slot here has a second provider, so the order
 * does not change a result.
 *
 * The rule of the setup holds: **a filler loads its module when first called, never when this file is imported**, because a
 * module a setup file imports is evaluated before a test's `vi.mock` calls take effect.
 */
import { beforeAll } from 'vitest';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../../shared/test/coldImportHookTimeout.js';
import type { SlotFunction } from '../../../shared/lib/needs.js';
import { coreNeeds, type CoreNeeds } from '../../../modules/core/needs.js';
import { gitHubMemoryGitFields } from '../lib/memoryGitFields.js';

export function fillGhForTests(): void {
  // `core`'s effect slot `nodesMoved`, under the composition's name: `moveNode` calls it synchronously right after its
  // commit (a test asserts the mirror was asked as soon as the move answers), and many tests mock
  // `tools/gh/integrations/github/mirrorNodeMove.js`, which the filler's file imports. So the filler is loaded before the
  // first test of each file, when that file's mocks are in place.
  let mirrorMovedNodes: SlotFunction<CoreNeeds['nodesMoved']> | null = null;

  beforeAll(async () => {
    mirrorMovedNodes = (await import('../integrations/github/nodesMovedFiller.js')).mirrorMovedNodes;
  }, COLD_IMPORT_HOOK_TIMEOUT_MS);

  coreNeeds.provide('nodesMoved', 'tools/gh', (db, move) => {
    if (mirrorMovedNodes === null) {
      throw new Error(
        "core's slot nodesMoved was called before the test setup loaded the mirror (src/composition/test/fillAboveCore.ts " +
          'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
      );
    }
    return mirrorMovedNodes(db, move);
  });

  // `core`'s required slot `memoryGitFields`, `tools/gh`'s check under the composition's name. It is synchronous, so it
  // cannot load its module on the call; the file and the two it imports (`gitSource.ts`, `gitRef.ts`) import nothing else
  // at run time, and no test mocks any of the three.
  coreNeeds.provide('memoryGitFields', 'tools/gh', gitHubMemoryGitFields);
}
