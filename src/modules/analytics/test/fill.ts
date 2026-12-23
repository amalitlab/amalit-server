/**
 * What `analytics` provides to the registers below it, for a test at the `all` level (hadron-server#6897, PR 3f): the
 * cleanup step `writesToFinish` of `shared` and `core`'s effect slot `nodesUsed`, under the composition's names
 * (`src/composition/hooks.ts`). A filler belongs to the module that PROVIDES it. `analytics` imports `core` and below, so
 * this file imports no module above `core`.
 *
 * **Not here:** `platform`'s slot `usageActivity` (`analytics` provides it, but its register and type are `platform`'s and
 * `analytics` may not import `platform`) stays in `src/composition/test/fillAboveCore.ts`, as does `analytics`' own slot
 * `requestCountsAsActivity`, which `platform` provides.
 *
 * **Order:** `fillAboveCore.ts` calls `fillAnalyticsForTests()` after chatbot's. No slot here has a second provider, so the
 * order does not change a result.
 *
 * The rule of the setup holds: **a filler loads its module when first called, never when this file is imported**, because a
 * module a setup file imports is evaluated before a test's `vi.mock` calls take effect.
 */
import { beforeAll } from 'vitest';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../../shared/test/coldImportHookTimeout.js';
import type { SlotFunction } from '../../../shared/lib/needs.js';
import { testCleanupNeeds } from '../../../shared/test/cleanupSteps.js';
import { coreNeeds, type CoreNeeds } from '../../core/needs.js';

export function fillAnalyticsForTests(): void {
  // What `cleanDb` asks of the modules above `shared` (`shared/test/cleanupSteps.ts`), a register only the test setup fills.
  // Each filler is a loader that `shared/test/helpers.ts` calls when it is loaded, so a step acts on the module instance
  // a static import in that file would have bound, and a test's `vi.mock` of either module still applies.
  testCleanupNeeds.provide('writesToFinish', 'analytics', async () => (await import('../lib/usageRecorder.js')).drainNodeUsage);

  // `core`'s effect slot `nodesUsed`, under the composition's name. `core`'s doors call it synchronously and it returns at
  // once, so it cannot load its module on the call (a filler that loaded first would start the use record later than a
  // server does); and it must not be imported here either, because a test mocks `analytics/lib/usageRecorder.js` and a
  // module this file imports is evaluated before a test's mocks apply. So the recorder is loaded before the first test of
  // each file, when the file's mocks are in place, and it is the instance the test file's own imports bound (the one whose
  // writes `cleanDb` waits for).
  let recordNodeUsage: SlotFunction<CoreNeeds['nodesUsed']> | null = null;

  beforeAll(async () => {
    recordNodeUsage = (await import('../lib/usageRecorder.js')).recordNodeUsage;
  }, COLD_IMPORT_HOOK_TIMEOUT_MS);

  coreNeeds.provide('nodesUsed', 'analytics', (db, use, nodes, user) => {
    if (recordNodeUsage === null) {
      throw new Error(
        "core's slot nodesUsed was called before the test setup loaded the usage recorder (src/composition/test/fillAboveCore.ts " +
          'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
      );
    }
    recordNodeUsage(db, use, nodes, user);
  });
}
