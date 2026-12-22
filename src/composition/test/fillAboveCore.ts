/**
 * Every module above `core` fills what it provides, for a test at the `all` level (hadron-server#6897): the handlers and
 * slots `platform`, `proj`, `billing`, `analytics`, `chatbot`, `team` and `tools/gh` give the registers below them, under the
 * composition's names (`src/composition/hooks.ts`). `registerHooks.ts` loads this file for every test unless
 * `AMALIT_TEST_FILLERS` chooses the `core` level (`fillerLevel.ts`); `core`'s own fillers are `core/test/fill.ts`.
 *
 * The rule of the setup holds here: **the handlers load their module when first called, never when this file is
 * imported**, because a module a setup file imports is evaluated before a test's `vi.mock` calls take effect. The
 * header of the old single setup file said it at length: a test that mocks something a cascade imports (the alias
 * writer in `core/lib/urnAlias.js`, for one) would silently get the real one.
 */
import { beforeAll } from 'vitest';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../shared/test/coldImportHookTimeout.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds, type CoreNeeds } from '../../modules/core/needs.js';
import type { SlotFunction } from '../../shared/lib/needs.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';
import { platformNeeds, type UsageActivityRead } from '../../modules/platform/needs.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import { isUsageActivityBucketSize } from '../../modules/analytics/lib/usageActivity.js';
import { APP_ROW_ACTS_PROVIDER, fullAppRowActs } from '../appRowActs.js';
import { gitHubMemoryGitFields } from '../../tools/gh/lib/memoryGitFields.js';
import { chatbotContainerParents } from '../../modules/chatbot/lib/containerParents.js';
import { fillPlatformForTests } from '../../modules/platform/test/fill.js';
import { fillProjForTests } from '../../modules/proj/test/fill.js';
import { fillTeamForTests } from '../../modules/team/test/fill.js';

// `platform`'s own fillers first, as they were registered first in this file: the order of a register's providers
// is the order they are filled in (`core`'s `urnKinds` lists `platform`, then `proj`). Platform's are in `platform/test/fill.ts`.
fillPlatformForTests();
// `proj`'s own fillers next, in `proj/test/fill.ts`: `core`'s `urnKinds` lists `platform`, then `proj`.
fillProjForTests();
// `team`'s own fillers last, after `platform`'s and `proj`'s, in `team/test/fill.ts`: it provides to `core`, `platform` and `proj`, all filled before.
fillTeamForTests();

// What `cleanDb` asks of the modules above `shared` (`shared/test/cleanupSteps.ts`), a register only this file fills.
// Each filler is a loader that `shared/test/helpers.ts` calls when it is loaded, so a step acts on the module instance
// a static import in that file would have bound, and a test's `vi.mock` of either module still applies.
testCleanupNeeds.provide('writesToFinish', 'analytics', async () => (await import('../../modules/analytics/lib/usageRecorder.js')).drainNodeUsage);
testCleanupNeeds.provide('stateToForget', 'billing', async () => (await import('../../modules/billing/lib/metering/priceCache.js')).clearPriceCache);

// `auth`'s slots for deleting an owner, under the composition's names. Loaded on the call: tests mock what these
// files import (the tool client, the chat tool teardown, the asset purge).
const ledger = () => import('../../modules/billing/lib/metering/ledgerOwner.js');

authNeeds.provide('ownerLedgerSnapshotFresh', 'billing', async (tx, db, owner) => (await ledger()).assertLedgerSnapshotFresh(tx, db, owner));
authNeeds.provide('detachOwnerFromLedger', 'billing', async (tx, owner) => (await ledger()).detachOwnerFromLedger(tx, owner));

// `core`'s effect slot `nodesUsed`, under the composition's name. `core`'s doors call it synchronously and it returns at
// once, so it cannot load its module on the call (a filler that loaded first would start the use record later than a
// server does); and it must not be imported here either, because a test mocks `analytics/lib/usageRecorder.js` and a
// module this file imports is evaluated before a test's mocks apply. So, like the families above, the recorder is
// loaded before the first test of each file, when the file's mocks are in place, and it is the instance the test file's
// own imports bound (the one whose writes `cleanDb` waits for).
let recordNodeUsage: SlotFunction<CoreNeeds['nodesUsed']> | null = null;

beforeAll(async () => {
  recordNodeUsage = (await import('../../modules/analytics/lib/usageRecorder.js')).recordNodeUsage;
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

// `core`'s effect slot `nodesMoved`, under the composition's name, for the same reasons: `moveNode` calls it
// synchronously right after its commit (a test asserts the mirror was asked as soon as the move answers), and many
// tests mock `tools/gh/integrations/github/mirrorNodeMove.js`, which the filler's file imports. So the filler is loaded
// before the first test of each file, when that file's mocks are in place.
let mirrorMovedNodes: SlotFunction<CoreNeeds['nodesMoved']> | null = null;

beforeAll(async () => {
  mirrorMovedNodes = (await import('../../tools/gh/integrations/github/nodesMovedFiller.js')).mirrorMovedNodes;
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

// `core`'s effect slot `embeddingSpent`, under the composition's name. Loaded on the call, like the slots of a deletion:
// the embedding job awaits it, and tests mock `billing/lib/metering/index.js`, which the filler's file imports.
const embeddingSpend = () => import('../../modules/billing/lib/metering/embeddingSpend.js');

coreNeeds.provide('embeddingSpent', 'billing', async (db, spend) => (await embeddingSpend()).recordEmbeddingSpend(db, spend));

// `core`'s required slot `appRowActs`, the composition's record under its name (`../appRowActs.ts`). Both of its parts,
// `platform`'s and `proj`'s, import only types at load and load their bodies when a member is asked, so importing the
// record here loads none of their modules, and a test's `vi.mock` of `proj/lib/agentTasks/events.js` (three test files
// mock it) still applies when the record's member is asked.
coreNeeds.provide('appRowActs', APP_ROW_ACTS_PROVIDER, fullAppRowActs);

// `core`'s required slot `memoryGitFields`, `tools/gh`'s check under the composition's name. It is synchronous, so it
// cannot load its module on the call; the file and the two it imports (`gitSource.ts`, `gitRef.ts`) import nothing
// else at run time, and no test mocks any of the three.
coreNeeds.provide('memoryGitFields', 'tools/gh', gitHubMemoryGitFields);

// `core`'s answer slot `containerParents`, `chatbot`'s record under the composition's name. The record imports only types
// at load and loads `chatbot/lib/chatbotAncestors.ts` when a member is asked, so importing it here loads none of
// `platform`'s Agent reads, and a test's `vi.mock` of anything they import still applies.
coreNeeds.provide('containerParents', 'chatbot', () => chatbotContainerParents);

// `core`'s answer slots `clientErrorMappings` and `toolRefusal` (#6871), under the composition's names. Both are read on every
// error and answer at once, so neither can load its module on the call; and their files name the error classes of every
// module, so this file must not import them (a module this file imports is evaluated before a test's `vi.mock` applies, and
// `instanceof` must test the classes the test file's own imports bound). So, like the families above, they are loaded before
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
      "core's slot clientErrorMappings was read before the test setup loaded the list (src/composition/test/fillAboveCore.ts " +
        'loads it before the first test of a file). Format the error from a test or a hook, not while the file is collected.',
    );
  }
  return clientErrorMappings();
});

coreNeeds.provide('toolRefusal', 'composition', (error) => {
  if (moduleToolRefusal === null) {
    throw new Error(
      "core's slot toolRefusal was read before the test setup loaded its filler (src/composition/test/fillAboveCore.ts " +
        'loads it before the first test of a file). Answer the error from a test or a hook, not while the file is collected.',
    );
  }
  return moduleToolRefusal(error);
});

// `platform`'s slot `runTools` (`platform/needs.ts`), under the composition's name. It loads the run tools on the call,
// never here: the list imports the run tools of every module (about two seconds for a test file that would not
// otherwise load them), and a test's `vi.mock` of any of them must still apply (the header above). The slot answers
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
// this file imports is evaluated before a test's mocks apply (the header above).
analyticsNeeds.provide('requestCountsAsActivity', 'platform', async (db, user, sessionId, opts) =>
  (await import('../../modules/platform/lib/requestActivity.js')).attributedRequestActivity(db, user, sessionId, opts));

