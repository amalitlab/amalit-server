/**
 * Vitest setup: register the hooks between modules, as the composition does for a running server (#6153).
 *
 * A test may call an `auth` door directly (`orgMutations.updateMyProfile`, `mergeUsers`) without loading the
 * composition's resolver map, and such a door refuses a rename or a merge when no handler is registered. This file
 * gives every test file the handlers a server has, under the names the composition uses (`src/composition/hooks.ts`).
 *
 * **The handlers here load their module when they are first called, never when this file is imported.** A module a
 * setup file imports is evaluated before the test file's `vi.mock` calls take effect, so a test that mocks something
 * the cascade imports (the alias writer in `core/lib/urnAlias.js`, for one) would silently get the real one. A test
 * that loads the composition's resolver map replaces these with the composition's own, in its own module graph.
 *
 * A test of the hook itself clears the handlers (`clearOwnerRootHandlers`) and registers what it needs.
 *
 * **Each module fills what it provides** (hadron-server#6897): `core` in `src/modules/core/test/fill.ts`, and every module
 * above `core` in `fillAboveCore.ts` (still one file; it splits module by module in the slices that follow). Which of
 * them a test gets is `fillerLevel.ts`: every module by default, `auth` and `core` alone with `AMALIT_TEST_FILLERS` set,
 * which only the auth+core CI lane does. At that level the slots a module above `core` would fill are answered by the
 * memory-only server's answers (`fillMemoryOnly.ts`); since #6899 none is left empty.
 */
import { beforeAll, expect } from 'vitest';
import { fillCoreForTests } from '../../modules/core/test/fill.js';
import { markNeedsComposed } from '../../shared/lib/needs.js';
import { fillMemoryOnlyForTests, loadMemoryOnlyLists } from './fillMemoryOnly.js';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../shared/test/coldImportHookTimeout.js';
import { fillerLevelOf } from './fillerLevel.js';

fillCoreForTests();
if (fillerLevelOf(process.env.AMALIT_TEST_FILLERS, expect.getState().testPath) === 'all') {
  // Loaded here, not imported above, so that a test at the `core` level never evaluates a module above `core`.
  await import('./fillAboveCore.js');
} else {
  fillMemoryOnlyForTests();
  beforeAll(loadMemoryOnlyLists, COLD_IMPORT_HOOK_TIMEOUT_MS);
}

// The setup stands in for the composition, so it also says the registers are filled (`shared/lib/needs.ts`).
markNeedsComposed();
