/**
 * What the composition itself provides to the registers below it, for a test at the `all` level (hadron-server#6897, #8153):
 * the six slots no module's own fill file can hold, under the composition's names (`src/composition/hooks.ts`). Each is
 * here by the import order (`ALLOWED` in `scripts/modules/report-boundaries.mjs`): `appRowActs` joins `platform` and `proj`;
 * `clientErrorMappings`, `toolRefusal` and `runTools` name the classes and tools of every module; `usageActivity` and
 * `requestCountsAsActivity` cross `analytics` and `platform`, which may not import each other.
 *
 * **Order:** `fillAboveCore.ts` calls `fillCompositionForTests()` last, after every module's own filler. No slot here has a second
 * provider, so the order does not change a result.
 *
 * The rule of the setup holds: **the handlers load their module when first called, never when this file is imported**, because
 * a module a setup file imports is evaluated before a test's `vi.mock` calls take effect.
 */
import { beforeAll } from 'vitest';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../shared/test/coldImportHookTimeout.js';
import type { SlotFunction } from '../../shared/lib/needs.js';
import { coreNeeds, type CoreNeeds } from '../../modules/core/needs.js';
import { platformNeeds, type UsageActivityRead } from '../../modules/platform/needs.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import { isUsageActivityBucketSize } from '../../modules/analytics/lib/usageActivity.js';
import { APP_ROW_ACTS_PROVIDER, fullAppRowActs } from '../appRowActs.js';

export function fillCompositionForTests(): void {
  // `core`'s required slot `appRowActs`, the composition's record under its name (`../appRowActs.ts`). Both of its parts,
  // `platform`'s and `proj`'s, import only types at load and load their bodies when a member is asked, so importing the
  // record here loads none of their modules, and a test's `vi.mock` of `proj/lib/agentTasks/events.js` (three test files
  // mock it) still applies when the record's member is asked.
  coreNeeds.provide('appRowActs', APP_ROW_ACTS_PROVIDER, fullAppRowActs);

  // `core`'s answer slots `clientErrorMappings` and `toolRefusal` (#6871), under the composition's names. Both are read on every
  // error and answer at once, so neither can load its module on the call; and their files name the error classes of every
  // module, so this file must not import them (a module this file imports is evaluated before a test's `vi.mock` applies, and
  // `instanceof` must test the classes the test file's own imports bound). So, like the module fillers, they are loaded before
  // the first test of each file, when the file's mocks are in place. An error formatted earlier than that (while a file is
  // being collected) is refused, never answered from an empty list.
  let clientErrorMappings: SlotFunction<CoreNeeds['clientErrorMappings']> | null = null;
  let moduleToolRefusal: SlotFunction<CoreNeeds['toolRefusal']> | null = null;

  beforeAll(async () => {
    const list = (await import('../api/graphql/clientErrorMappings.js')).CLIENT_ERROR_MAPPINGS;
    clientErrorMappings = () => list;
    moduleToolRefusal = (await import('../mcp/toolRefusals.js')).moduleToolRefusal;
  }, COLD_IMPORT_HOOK_TIMEOUT_MS);

  coreNeeds.provide('clientErrorMappings', 'composition', () => {
    if (clientErrorMappings === null) {
      throw new Error(
        "core's slot clientErrorMappings was read before the test setup loaded the list (src/composition/test/fillComposition.ts " +
          'loads it before the first test of a file). Format the error from a test or a hook, not while the file is collected.',
      );
    }
    return clientErrorMappings();
  });

  coreNeeds.provide('toolRefusal', 'composition', (error) => {
    if (moduleToolRefusal === null) {
      throw new Error(
        "core's slot toolRefusal was read before the test setup loaded its filler (src/composition/test/fillComposition.ts " +
          'loads it before the first test of a file). Answer the error from a test or a hook, not while the file is collected.',
      );
    }
    return moduleToolRefusal(error);
  });

  // `platform`'s slot `runTools` (`platform/needs.ts`), under the composition's name. It loads the run tools on the call,
  // never here: the list imports the run tools of every module (about two seconds for a test file that would not
  // otherwise load them), and a test's `vi.mock` of any of them must still apply (the header). The slot answers
  // with a promise for this reason. A test that loads the composition gets the composition's own filler.
  platformNeeds.provide('runTools', 'composition', async (names) => (await import('../lib/runner/tools/index.js')).resolveRunTools(names));

  // `platform`'s slot `usageActivity` (`platform/needs.ts`), under the composition's name. The query loads on the call,
  // as every filler here does; the bucket-size guard answers at once, so its file is imported: it imports nothing but
  // the generated client, and no test mocks it.
  platformNeeds.provide('usageActivity', 'analytics', () => Object.freeze<UsageActivityRead>({
    query: async (args, ctx) =>
      (await import('../../modules/analytics/api/graphql/schema/resolvers.query.usage.js')).usageQueries.usageActivity(null, args, ctx),
    isBucketSize: isUsageActivityBucketSize,
  }));

  // `analytics`' slot `requestCountsAsActivity` (`analytics/needs.ts`), under the composition's name. It loads
  // `platform`'s judgment on the call, never here: tests replace the session files it reads with `vi.mock`, and a module
  // this file imports is evaluated before a test's mocks apply (the header).
  analyticsNeeds.provide('requestCountsAsActivity', 'platform', async (db, user, sessionId, opts) =>
    (await import('../../modules/platform/lib/requestActivity.js')).attributedRequestActivity(db, user, sessionId, opts));
}
