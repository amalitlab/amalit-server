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
 */
import { beforeAll } from 'vitest';
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../../modules/auth/lib/hooks/ownerRoot.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds, type CoreNeeds, type OwnedNodeFamily } from '../../modules/core/needs.js';
import { markNeedsComposed, type SlotFunction } from '../../shared/lib/needs.js';
import { refuseReservedTeamHandle } from '../../modules/platform/lib/teamTagSnapshot.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { platformNeeds, type UsageActivityRead, type WorkerTerminalNeed } from '../../modules/platform/needs.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import {
  projNeeds, type AlarmDoors, type AssigneeStops, type AssignmentLaunch, type ContextResets, type EventPayloads, type HostKeyDoors,
  type MatcherTickSteps, type RegisterAnswers, type SessionEnds, type StallTickSteps, type StoppedAndHeld, type WakeBudget,
} from '../../modules/proj/needs.js';
import { isUsageActivityBucketSize } from '../../modules/analytics/lib/usageActivity.js';
import { authoredNodeFields } from '../../modules/core/lib/nodeTrackedFields.js';
import { workerReferenceError } from '../../modules/platform/lib/workerReferenceError.js';
import { platformUrnKindList } from '../../modules/platform/lib/urnKinds.js';
import { projUrnKindList } from '../../modules/proj/lib/urnKinds.js';
import { platformOwnerKindList } from '../../modules/platform/lib/ownerKinds.js';
import { platformAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { registerOwnRightReader } from '../../modules/platform/lib/appMemoryLinks.js';
import { APP_ROW_ACTS_PROVIDER, fullAppRowActs } from '../appRowActs.js';
import { gitHubMemoryGitFields } from '../../tools/gh/lib/memoryGitFields.js';
import { agentBaseInheritance } from '../../modules/platform/lib/agentBaseInheritance.js';
import { skillExportMergedKeys } from '../../modules/platform/lib/skilldoc/exportsMerge.js';
import { agentTaskCreateExtras } from '../../modules/platform/lib/taskCreateExtras.js';
import { chatbotContainerParents } from '../../modules/chatbot/lib/containerParents.js';
import { appInstallTargetWrites } from '../../modules/platform/lib/installTarget.js';

// Each `beforeAll` below cold-imports a module graph. That is CPU work, and on a loaded host it outlasts vitest's 10 s hook
// default, which fails the whole test file in setup (#7688). Measured with one CPU shared with 16 busy loops: up to 75 s for
// the slowest hook (about 2 s on an unpinned run). This limit is for these hooks alone; the global `hookTimeout` stays.
const COLD_IMPORT_HOOK_TIMEOUT_MS = 120_000;

const handlers = () => import('../../modules/platform/lib/ownerRootHandlers.js');
const coreHandlers = () => import('../../modules/core/lib/ownerRootHandlers.js');
registerOwnerRootRenamedHandler('core', async (tx, fact) => (await coreHandlers()).coreOwnerRootRenamed(tx, fact));
registerUsersMergedHandler('core', async (tx, fact) => (await coreHandlers()).coreUsersMerged(tx, fact));

registerOwnerRootRenamedHandler('platform', async (tx, fact) => (await handlers()).platformOwnerRootRenamed(tx, fact));
registerUsersMergedHandler('platform', async (tx, fact) => (await handlers()).platformUsersMerged(tx, fact));

// What `cleanDb` asks of the modules above `shared` (`shared/test/cleanupSteps.ts`), a register only this file fills.
// Each filler is a loader that `shared/test/helpers.ts` calls when it is loaded, so a step acts on the module instance
// a static import in that file would have bound, and a test's `vi.mock` of either module still applies.
testCleanupNeeds.provide('writesToFinish', 'analytics', async () => (await import('../../modules/analytics/lib/usageRecorder.js')).drainNodeUsage);
testCleanupNeeds.provide('stateToForget', 'billing', async () => (await import('../../modules/billing/lib/metering/priceCache.js')).clearPriceCache);

// `auth`'s two slots (`auth/needs.ts`), under the composition's names. The alias lookup loads `core` when it is first
// called, like the handlers above: tests mock `core/lib/urnAlias.js`. The handle check is synchronous, so it cannot
// load its module on the call; `platform/lib/teamTagSnapshot.ts` imports only `graphql` and the mention token, and no
// test mocks either.
const aliases = () => import('../../modules/core/lib/urnAlias.js');

authNeeds.provide('refuseReservedHandle', 'platform', refuseReservedTeamHandle);
authNeeds.provide('organizationsOnceNamed', 'core', async (db, lookupUrn, findLive) => (await aliases()).organizationsOnceNamed(db, lookupUrn, findLive));
authNeeds.provide('userMergeCollisions', 'platform', async (ctx, sourceId, targetId) => (await import('../../modules/platform/lib/userMergeCollisions.js')).readableUserMergeCollisions(ctx, sourceId, targetId));
authNeeds.provide('userMergeOpenAlarmCount', 'proj', async (db, sourceId, targetId) => (await import('../../modules/proj/lib/agentTasks/userMergeAlarmCount.js')).userMergeOpenAlarmCount(db, sourceId, targetId));

// `auth`'s slots for deleting an owner, under the composition's names. Loaded on the call: tests mock what these
// files import (the tool client, the chat tool teardown, the asset purge).
const ledger = () => import('../../modules/billing/lib/metering/ledgerOwner.js');
const coreErasure = () => import('../../modules/core/controller/operations/erasePersonMemories.js');
const erasure = () => import('../../modules/platform/controller/operations/erasePersonData.js');

authNeeds.provide('ownerLedgerSnapshotFresh', 'billing', async (tx, db, owner) => (await ledger()).assertLedgerSnapshotFresh(tx, db, owner));
authNeeds.provide('beforePersonMemoriesErased', 'core', async (tx, userId) => (await coreErasure()).assertPersonMemoriesMayBeErased(tx, userId));
authNeeds.provide('erasePersonOwnedData', 'platform', async (tx, userId) => (await erasure()).erasePersonOwnedData(tx, userId));
authNeeds.provide('releasePersonHoldsAndSessions', 'platform', async (tx, userId) => (await erasure()).releasePersonHoldsAndSessions(tx, userId));
authNeeds.provide('erasePersonConnections', 'platform', async (tx, userId) => (await erasure()).erasePersonConnections(tx, userId));
authNeeds.provide('erasePersonMemberships', 'platform', async (tx, userId) => (await erasure()).erasePersonMemberships(tx, userId));
authNeeds.provide('deleteOwnerSecrets', 'platform', async (tx, ownerType, ownerId) => (await erasure()).deleteOwnerSecrets(tx, ownerType, ownerId));
authNeeds.provide('detachOwnerFromLedger', 'billing', async (tx, owner) => (await ledger()).detachOwnerFromLedger(tx, owner));
authNeeds.provide('endPersonGrants', 'platform', async (tx, userId) => (await erasure()).endPersonGrants(tx, userId));
authNeeds.provide('removeOrganizationChatTools', 'platform', async (tx, organizationId, deletedBy) => (await erasure()).removeOrganizationChatTools(tx, organizationId, deletedBy));

// `auth`'s slot for a member who leaves an organization. Loaded on the call, like the rest.
const departure = () => import('../../modules/platform/lib/grants/departure.js');

authNeeds.provide('endDepartedMemberGrants', 'platform', async (tx, organizationId, userId, how) => (await departure()).endDepartedMemberGrants(tx, organizationId, userId, how));

// `auth`'s slot for a person whose access is reduced. Loaded on the call, like the rest.
const sessionCredential = () => import('../../modules/platform/lib/workerSessionCredential.js');

authNeeds.provide('personAccessReduced', 'platform', async (tx, client, userId, organizationId) => (await sessionCredential()).personAccessReduced(tx, client, userId, organizationId));

// `core`'s two slots of a memory's change (`core/needs.ts`), under the composition's names. Loaded on the call, like
// the rest. No test mocks the fillers' file or `platform/lib/questions/index.js`, which it imports.
const containment = () => import('../../modules/platform/lib/questions/memoryContainment.js');

coreNeeds.provide('beforeMemoryRemoved', 'platform', async (tx, removal) => (await containment()).questionsBeforeMemoryRemoved(tx, removal));
coreNeeds.provide('beforeMemoryReconfigured', 'platform', async (tx, reconfiguration) => (await containment()).questionLogBeforeMemoryReconfigured(tx, reconfiguration));

// `core`'s slot `ownedNodeFamilies`, under the composition's name. `core`'s doors call it inside loops and it answers
// at once, so it cannot load its module on the call; and it must not be imported here either, because two test files
// replace `platform/lib/bootPrompt.js` with `vi.mock` and a module this file imports is evaluated before a test's
// mocks apply. So the families are loaded before the first test of each file, when the file's mocks are in place.
// A door called earlier than that (while a test file is being collected) is refused, never answered with no family.
let nodeFamilies: readonly OwnedNodeFamily[] | null = null;

beforeAll(async () => {
  nodeFamilies = (await import('../../modules/platform/lib/ownedNodeFamilies.js')).platformNodeFamilies;
}, COLD_IMPORT_HOOK_TIMEOUT_MS);

coreNeeds.provide('ownedNodeFamilies', 'platform', () => {
  if (nodeFamilies === null) {
    throw new Error(
      "core's slot ownedNodeFamilies was read before the test setup loaded the families (src/composition/test/registerHooks.ts " +
        'loads them before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  return nodeFamilies;
});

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
      "core's slot nodesUsed was called before the test setup loaded the usage recorder (src/composition/test/registerHooks.ts " +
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
      "core's slot nodesMoved was called before the test setup loaded the mirror (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  return mirrorMovedNodes(db, move);
});

// `core`'s effect slot `embeddingSpent`, under the composition's name. Loaded on the call, like the slots of a deletion:
// the embedding job awaits it, and tests mock `billing/lib/metering/index.js`, which the filler's file imports.
const embeddingSpend = () => import('../../modules/billing/lib/metering/embeddingSpend.js');

coreNeeds.provide('embeddingSpent', 'billing', async (db, spend) => (await embeddingSpend()).recordEmbeddingSpend(db, spend));

// `core`'s slot `recordedCall`, under the composition's name. It wraps a door's call, so a filler that loaded its module
// first would start the call later than a server does; and a module this file imports is evaluated before a test's
// mocks apply. So, like the slots above, `team`'s recorder is loaded before the first test of each file.
let recordedKeyCall: CoreNeeds['recordedCall'] | null = null;

beforeAll(async () => {
  recordedKeyCall = (await import('../../modules/team/lib/hostOperations/hostKey.js')).recordedKeyCall;
}, COLD_IMPORT_HOOK_TIMEOUT_MS);

coreNeeds.provide('recordedCall', 'team', (db, caller, use, call, countOf) => {
  if (recordedKeyCall === null) {
    throw new Error(
      "core's slot recordedCall was called before the test setup loaded team's recorder (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  return recordedKeyCall(db, caller, use, call, countOf);
});

// `core`'s answer slot `urnKinds`, the composition's lists under its names and in its order (`platform`, then `proj`).
// Each list states its kinds' type words and `#data` acceptance and loads a kind's resolver only when a URN of the kind
// is resolved (`platform/lib/urnKinds.ts`), so importing the lists here loads no resolver graph, and a test's `vi.mock`
// of a module a resolver calls still applies when the resolver is loaded.
coreNeeds.provide('urnKinds', 'platform', platformUrnKindList);
coreNeeds.provide('urnKinds', 'proj', projUrnKindList);

// `core`'s answer slot `ownerKinds`, the composition's list under its name. The list states each kind's word, column and
// parts and loads a kind's body only when a door asks one of its members (`platform/lib/ownerKinds.ts`), so importing
// it here loads no body, and a test's `vi.mock` of a module a body calls still applies when the body is loaded.
coreNeeds.provide('ownerKinds', 'platform', platformOwnerKindList);

// `core`'s answer slot `sharedDataFields`, under the composition's name. Loaded on the call, like the slots of a deletion:
// the reads await it, and a module this file imports is evaluated before a test's mocks apply.
const sharedFields = () => import('../../modules/platform/lib/declaredMemoryWideFields.js');

coreNeeds.provide('sharedDataFields', 'platform', async (db, memory) => (await sharedFields()).declaredMemoryWideFields(db, memory));

// `core`'s required slot `memoryAccessRules`, the composition's record under its name. The record states each rule's key
// and loads the body of an answer when it is asked (`platform/lib/auth/memoryAccessRules.ts` imports only types), so
// importing it here loads none of `platform`'s modules, and a test's `vi.mock` of a module a body uses (the
// installations of an App, the authority anchors) still applies when the body is loaded. Every member it answers on
// the call is awaited by the gate; the one synchronous read, the record itself, answers at once.
coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);

// `core`'s slots of what a module above writes inside its memory doors (`core/needs.ts`), under the composition's names.
// The four that are awaited load their module on the call, like the slots of a deletion: a test mocks
// `core/lib/nodeCrypto.js`, which the chat fillers' file imports. The refusal is synchronous, so it cannot load its
// module on the call; like the families above, it is loaded before the first test of each file, when that file's mocks
// are in place, and a refusal asked earlier is refused, never swallowed.
const chatEncryption = () => import('../../modules/platform/lib/chatEncryption.js');
const agentLinks = () => import('../../modules/platform/lib/agentPublicCongruence.js');
let encryptionHeldBack: CoreNeeds['memoryEncryptionHeldBack'] | null = null;

beforeAll(async () => {
  encryptionHeldBack = (await chatEncryption()).chatEncryptionHeldBack;
}, COLD_IMPORT_HOOK_TIMEOUT_MS);

coreNeeds.provide('memoryEncryptedOnPromotion', 'platform', async (tx, promotion) => (await chatEncryption()).chatsEncryptedOnPromotion(tx, promotion));
coreNeeds.provide('memoryNodeEncrypted', 'platform', async (tx, node) => (await chatEncryption()).chatOfNodeEncrypted(tx, node));
coreNeeds.provide('memoryEncryptionHeldBack', 'platform', (report) => {
  if (encryptionHeldBack === null) {
    throw new Error(
      "core's slot memoryEncryptionHeldBack was asked before the test setup loaded platform's filler (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
    );
  }
  encryptionHeldBack(report);
});
coreNeeds.provide('beforeMemoryVisibilityChange', 'platform', async (db, change) => (await agentLinks()).agentLinksBeforeVisibilityChange(db, change));
coreNeeds.provide('memoryVisibilityChanged', 'platform', async (tx, change) => (await agentLinks()).agentLinksOnVisibilityChanged(tx, change));

// `core`'s required slot `appRowActs`, the composition's record under its name (`../appRowActs.ts`). Both of its parts,
// `platform`'s and `proj`'s, import only types at load and load their bodies when a member is asked, so importing the
// record here loads none of their modules, and a test's `vi.mock` of `proj/lib/agentTasks/events.js` (three test files
// mock it) still applies when the record's member is asked.
coreNeeds.provide('appRowActs', APP_ROW_ACTS_PROVIDER, fullAppRowActs);

// `core`'s required slot `memoryGitFields`, `tools/gh`'s check under the composition's name. It is synchronous, so it
// cannot load its module on the call; the file and the two it imports (`gitSource.ts`, `gitRef.ts`) import nothing
// else at run time, and no test mocks any of the three.
coreNeeds.provide('memoryGitFields', 'tools/gh', gitHubMemoryGitFields);

// `core`'s answer slot `memoryInheritance`, `platform`'s record under the composition's name. The record imports only
// types at load and loads `platform/lib/effectiveSystemMemory.ts` when a member is asked, so importing it here loads
// none of `platform`'s modules, and a test's `vi.mock` of that file (the race tests of #1885 mock it) still applies.
coreNeeds.provide('memoryInheritance', 'platform', () => agentBaseInheritance);

// `core`'s answer slot `mergedPropertyKeys`, `platform`'s function under the composition's name. Its file imports one
// constant of the skill declaration (no I/O, no module of `platform` beside the declaration reader), and the answer is
// synchronous, asked under a node's lock, so it cannot be loaded on the call.
coreNeeds.provide('mergedPropertyKeys', 'platform', skillExportMergedKeys);

// `core`'s answer slot `taskCreateExtras`, `platform`'s record under the composition's name. The record imports only
// types at load and loads `platform/lib/taskIndexEdge.ts` when a member is asked, so importing it here loads none of
// `platform`'s GraphQL helpers, and a test's `vi.mock` of anything they import still applies.
coreNeeds.provide('taskCreateExtras', 'platform', () => agentTaskCreateExtras);

// `core`'s answer slot `containerParents`, `chatbot`'s record under the composition's name. The record imports only types
// at load and loads `chatbot/lib/chatbotAncestors.ts` when a member is asked, so importing it here loads none of
// `platform`'s Agent reads, and a test's `vi.mock` of anything they import still applies.
coreNeeds.provide('containerParents', 'chatbot', () => chatbotContainerParents);

// `core`'s answer slot `agentListsTask`, under the composition's name, loaded on the call (a test mocks `platform`'s files).
coreNeeds.provide('agentListsTask', 'platform', async (...args) => (await import('../../modules/platform/lib/agentListsTask.js')).agentListsTask(...args));
// `core`'s answer slot `installTarget`, `platform`'s record under the composition's name. The record imports only types at
// load and loads `platform/api/graphql/schema/installMemory.ts` when it is asked, so importing it here loads none of
// `platform`'s GraphQL helpers, and a test's `vi.mock` of anything they import still applies.
coreNeeds.provide('installTarget', 'platform', () => appInstallTargetWrites);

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
      "core's slot clientErrorMappings was read before the test setup loaded the list (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Format the error from a test or a hook, not while the file is collected.',
    );
  }
  return clientErrorMappings();
});

coreNeeds.provide('toolRefusal', 'composition', (error) => {
  if (moduleToolRefusal === null) {
    throw new Error(
      "core's slot toolRefusal was read before the test setup loaded its filler (src/composition/test/registerHooks.ts " +
        'loads it before the first test of a file). Answer the error from a test or a hook, not while the file is collected.',
    );
  }
  return moduleToolRefusal(error);
});

// The own-right reader of `platform`'s link and read-grant judges (`platform/lib/appMemoryLinks.ts`), as the composition
// registers it (`registerLinkReader` in `src/composition/hooks.ts`). It loads `core`'s GraphQL helpers on the call, not
// here: they import much of the tree, and a test's `vi.mock` of any of it must still apply (the header above). A test that
// loads the composition's resolver map, or the composition itself, registers the helpers' function directly.
registerOwnRightReader(async (ctx, memoryId) =>
  (await import('../../modules/core/api/graphql/schema/resolvers.helpers.js')).holdsContentReadIndependently(ctx as never, memoryId));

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

// `platform`'s six slots of `team` (`platform/needs.ts`, "The six slots of `team`"), under the composition's name.
// Every record the setup hands to a slot of `platform` is frozen, as the composition's are: a test that changed one
// would pass here and throw on a server.
// Each loads `team`'s file on the call and hands over its functions as they are, as the composition does
// (`hooks.ts`, `providePlatformNeeds`); the slots answer with a promise for this reason.
platformNeeds.provide('stopSignals', 'team', async () => {
  const state = await import('../../modules/team/lib/stopSignals/state.js');
  const lifecycle = await import('../../modules/team/lib/stopSignals/lifecycle.js');
  return Object.freeze({
    lockStopFence: state.lockStopFence, appStopSignalLive: state.appStopSignalLive,
    reconcileStopCoverage: lifecycle.reconcileStopCoverage,
  });
});
platformNeeds.provide('workerResets', 'team', async () => {
  const m = await import('../../modules/team/lib/contextReset/contextReset.js');
  return Object.freeze({ isWorkerResetting: m.isWorkerResetting });
});
platformNeeds.provide('launchGrants', 'team', async () => {
  const m = await import('../../modules/team/lib/hostOperations/launch.js');
  return Object.freeze({ loadLiveGrant: m.loadLiveGrant, sameHold: m.sameHold, consumeGrant: m.consumeGrant, failOperation: m.failOperation });
});
platformNeeds.provide('generatedTickers', 'team', async () => {
  const templates = await import('../../modules/team/lib/tickers/agentTickerTemplates.js');
  const lock = await import('../../modules/team/lib/tickers/appTickerLock.js');
  const views = await import('../../modules/team/lib/tickers/reasonViews.js');
  return Object.freeze({
    lockAppTickers: lock.lockAppTickers, lockAgentTemplates: templates.lockAgentTemplates,
    planGeneratedTickers: templates.planGeneratedTickers,
    instantiateAgentTickerTemplates: templates.instantiateAgentTickerTemplates,
    endGeneratedTickersForWorker: templates.endGeneratedTickersForWorker,
    enumReasons: views.enumReasons, alarmReasonsOf: views.alarmReasonsOf,
    GeneratedTickerLimitError: templates.GeneratedTickerLimitError,
    GeneratedAgentNotInstalledError: templates.GeneratedAgentNotInstalledError,
    GeneratedTickerNameTakenError: templates.GeneratedTickerNameTakenError,
    GeneratedNameTooLongError: templates.GeneratedNameTooLongError,
  });
});
platformNeeds.provide('roleRepoAffinity', 'team', async () => {
  const m = await import('../../modules/team/lib/roleRepoAffinity.js');
  return Object.freeze({ loadAppRepoAffinity: m.loadAppRepoAffinity });
});
platformNeeds.provide('workerTerminal', 'team', async () => {
  const m = await import('../../modules/team/lib/workerTerminal.js');
  return Object.freeze<WorkerTerminalNeed>({ workerTerminalView: (stored) => m.workerTerminalView(stored as Parameters<typeof m.workerTerminalView>[0]) });
});

// `platform`'s five more slots of `team` (`platform/needs.ts`, "Five more slots of `team`"), the same way.
platformNeeds.provide('teamHosts', 'team', async () => {
  const m = await import('../../modules/team/lib/hostOperations/teamHosts.js');
  return Object.freeze({ isLiveTeamHost: m.isLiveTeamHost });
});
platformNeeds.provide('hostKeyUseReads', 'team', async () => {
  const m = await import('../../modules/team/api/graphql/schema/resolvers.hostOperation.js');
  return Object.freeze({ appKeyHostUses: m.appKeyHostUses, appKeyHostUsesPage: m.appKeyHostUsesPage });
});
platformNeeds.provide('postStamps', 'team', async () => {
  const m = await import('../../modules/team/lib/tickers/postStamp.js');
  return Object.freeze({ lockStampAuthority: m.lockStampAuthority, wakeStampsFor: m.wakeStampsFor });
});
platformNeeds.provide('actionAnswers', 'team', async () => {
  const index = await import('../../modules/team/api/graphql/schema/resolvers.actionRegisterIndex.js');
  const answer = await import('../../modules/team/lib/actionRegister/answer.js');
  return Object.freeze({ askingAgentId: index.askingAgentId, resolveActionAnswer: answer.resolveActionAnswer });
});
platformNeeds.provide('pendingChecks', 'team', async () => {
  const m = await import('../../modules/team/lib/tickers/checkPending.js');
  return Object.freeze({ loadPendingReasons: m.loadPendingReasons });
});

// `platform`'s slot `hostKeys` (`platform/needs.ts`, "`hostKeys`"), the same way: `team`'s own three functions.
platformNeeds.provide('hostKeys', 'team', async () => {
  const m = await import('../../modules/team/lib/hostOperations/hostKey.js');
  return Object.freeze({ keyEverHeldHostOperate: m.keyEverHeldHostOperate, recordHostKeyUseApart: m.recordHostKeyUseApart, recordedKeyCall: m.recordedKeyCall });
});

// `platform`'s two slots of `proj` (`platform/needs.ts`, "Two slots of `proj`"), the same way: `proj`'s own functions.
platformNeeds.provide('projectZero', 'proj', async () => {
  const m = await import('../../modules/proj/lib/agentTasks/projectZero.js');
  return Object.freeze({ ensureProjectZero: m.ensureProjectZero });
});
platformNeeds.provide('modelGroups', 'proj', async () => {
  const m = await import('../../modules/proj/lib/agentTasks/modelGroups.js');
  return Object.freeze({ effectiveModelGroups: m.effectiveModelGroups, matchingModelGroupNames: m.matchingModelGroupNames });
});

// `proj`'s two slots (`proj/needs.ts`, hadron-server#6887), the same way: `team`'s steps of the matcher tick and the
// stall tick, its own functions, loaded on the call, so a test that mocks one of `team`'s files gets its mock.
projNeeds.provide('matcherTickSteps', 'team', async () => {
  const hosts = await import('../../modules/team/lib/agentTasks/hosts.js');
  const stopSweep = await import('../../modules/team/lib/stopSignals/sweep.js');
  const capSweep = await import('../../modules/team/lib/contextReset/capSweep.js');
  const desired = await import('../../modules/team/lib/desiredState/desiredStart.js');
  return Object.freeze<MatcherTickSteps>({
    sweepLostHosts: hosts.sweepLostHosts, sweepExpiredStopSignals: stopSweep.sweepExpiredStopSignals,
    contextCapTick: capSweep.contextCapTick, startDesiredWorkers: desired.startDesiredWorkers,
  });
});
projNeeds.provide('stallTickSteps', 'team', async () => {
  const hostDelivery = await import('../../modules/team/lib/agentTasks/hostDelivery.js');
  const darkWorker = await import('../../modules/team/lib/agentTasks/darkWorker.js');
  const sweepRuns = await import('../../modules/team/lib/agentTasks/sweepRuns.js');
  const teamDark = await import('../../modules/team/lib/agentTasks/teamDark.js');
  const relaunch = await import('../../modules/team/lib/agentTasks/relaunchStuck.js');
  const sessionEnd = await import('../../modules/team/lib/hostOperations/sessionEnd.js');
  const settle = await import('../../modules/team/lib/hostOperations/settle.js');
  const contextReset = await import('../../modules/team/lib/contextReset/contextReset.js');
  return Object.freeze<StallTickSteps>({
    evaluateHostDelivery: hostDelivery.evaluateHostDelivery, evaluateDarkWorkers: darkWorker.evaluateDarkWorkers,
    evaluateStaleSweeps: sweepRuns.evaluateStaleSweeps, evaluateTeamDark: teamDark.evaluateTeamDark,
    evaluateRelaunchStuck: relaunch.evaluateRelaunchStuck, sweepSessionEndRequests: sessionEnd.sweepSessionEndRequests,
    sweepUnreportedHostOperations: settle.sweepUnreportedHostOperations, sweepContextResets: contextReset.sweepContextResets,
  });
});
// `proj`'s slot `stoppedAndHeld` (hadron-server#6889), the same way: `team`'s own functions and values, loaded on the call.
projNeeds.provide('stoppedAndHeld', 'team', async () => {
  const state = await import('../../modules/team/lib/stopSignals/state.js');
  const hosts = await import('../../modules/team/lib/agentTasks/hosts.js');
  const hostDelivery = await import('../../modules/team/lib/agentTasks/hostDelivery.js');
  const sessionEnd = await import('../../modules/team/lib/hostOperations/sessionEnd.js');
  const checkPending = await import('../../modules/team/lib/tickers/checkPending.js');
  const darkWorker = await import('../../modules/team/lib/agentTasks/darkWorker.js');
  return Object.freeze<StoppedAndHeld>({
    lockStopFence: state.lockStopFence, coveringSignals: state.coveringSignals, timeStoppedWorkers: state.timeStoppedWorkers,
    liveSql: state.liveSql, pendingSessionEndSql: sessionEnd.PENDING_SESSION_END_SQL, heldWorkerSql: hostDelivery.heldWorkerSql,
    loadLaunchable: hosts.loadLaunchable, loadPendingReasons: checkPending.loadPendingReasons, exemptPending: darkWorker.EXEMPT_PENDING,
  });
});
// `proj`'s slot `alarmDoors` (hadron-server#6888), the same way: `team`'s own functions, loaded on the call.
projNeeds.provide('alarmDoors', 'team', async () => {
  const hosts = await import('../../modules/team/lib/agentTasks/hosts.js');
  const contextReset = await import('../../modules/team/lib/contextReset/contextReset.js');
  const teamDark = await import('../../modules/team/lib/agentTasks/teamDark.js');
  return Object.freeze<AlarmDoors>({
    lockAppHostLapse: hosts.lockAppHostLapse, cancelLiveReset: contextReset.cancelLiveReset,
    holdForStopLease: contextReset.holdForStopLease, teamHealthView: teamDark.teamHealthView,
  });
});
// `proj`'s slot `registerAnswers` (hadron-server#6891), the same way: `team`'s own function, loaded on the call.
projNeeds.provide('registerAnswers', 'team', async () => {
  const answerCore = await import('../../modules/team/lib/actionRegister/answerCore.js');
  return Object.freeze<RegisterAnswers>({ openRegisterAnswers: answerCore.openRegisterAnswers });
});

// `proj`'s task-door slots (hadron-server#6890), the same way: `team`'s own functions, loaded on the call, so a test
// that mocks one of `team`'s files (the launch, the session end) gets its mock at the task door too.
projNeeds.provide('assigneeStops', 'team', async () => {
  const enforce = await import('../../modules/team/lib/stopSignals/enforce.js');
  return Object.freeze<AssigneeStops>({ refuseStoppedAssignee: enforce.refuseStoppedAssignee });
});
projNeeds.provide('wakeBudget', 'team', async () => {
  const dueWakes = await import('../../modules/team/lib/tickers/dueWakes.js');
  return Object.freeze<WakeBudget>({ lockWakeBudget: dueWakes.lockWakeBudget });
});
projNeeds.provide('assignmentLaunch', 'team', async () => {
  const launch = await import('../../modules/team/lib/hostOperations/launch.js');
  return Object.freeze<AssignmentLaunch>({ launchForAssignment: launch.launchForAssignment });
});
projNeeds.provide('sessionEnds', 'team', async () => {
  const sessionEnd = await import('../../modules/team/lib/hostOperations/sessionEnd.js');
  return Object.freeze<SessionEnds>({ requestSessionEnd: sessionEnd.requestSessionEnd, withdrawSessionEndRequests: sessionEnd.withdrawSessionEndRequests });
});
projNeeds.provide('contextResets', 'team', async () => {
  const contextReset = await import('../../modules/team/lib/contextReset/contextReset.js');
  return Object.freeze<ContextResets>({ requestContextResetSafely: contextReset.requestContextResetSafely });
});
projNeeds.provide('hostKeyDoors', 'team', async () => {
  const hostKey = await import('../../modules/team/lib/hostOperations/hostKey.js');
  return Object.freeze<HostKeyDoors>({ keyHostId: hostKey.keyHostId, runAsSelfRecordedKeyCall: hostKey.runAsSelfRecordedKeyCall });
});
projNeeds.provide('eventPayloads', 'team', async () => {
  const darkWorker = await import('../../modules/team/lib/agentTasks/darkWorker.js');
  return Object.freeze<EventPayloads>({ eventPayloadFor: darkWorker.eventPayloadFor });
});

// `analytics`' slot `requestCountsAsActivity` (`analytics/needs.ts`), under the composition's name. It loads
// `platform`'s judgment on the call, never here: tests replace the session files it reads with `vi.mock`, and a module
// this file imports is evaluated before a test's mocks apply (the header above).
analyticsNeeds.provide('requestCountsAsActivity', 'platform', async (db, user, sessionId, opts) =>
  (await import('../../modules/platform/lib/requestActivity.js')).attributedRequestActivity(db, user, sessionId, opts));

// The database client's two slots (`shared/integrations/db/needs.ts`), under the composition's names. Both are called
// inside a statement and answer at once, so neither can load its module on the call. Neither needs to:
// `core/lib/nodeTrackedFields.ts` imports nothing at run time, `platform/lib/workerReferenceError.ts` imports only
// `graphql` and the generated client, and no test mocks any of the three.
dbClientNeeds.provide('authoredNodeFields', 'core', authoredNodeFields);
dbClientNeeds.provide('refusalOfDatabaseError', 'platform', workerReferenceError);

// The setup stands in for the composition, so it also says the registers are filled (`shared/lib/needs.ts`).
markNeedsComposed();
