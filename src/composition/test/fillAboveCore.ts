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
import { platformNeeds, type UsageActivityRead, type WorkerTerminalNeed } from '../../modules/platform/needs.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import {
  projNeeds, type AlarmDoors, type AssigneeStops, type AssignmentLaunch, type ContextResets, type EventPayloads, type HostKeyDoors,
  type MatcherTickSteps, type RegisterAnswers, type SessionEnds, type StallTickSteps, type WakeBudget,
} from '../../modules/proj/needs.js';
import { isUsageActivityBucketSize } from '../../modules/analytics/lib/usageActivity.js';
import { projUrnKindList } from '../../modules/proj/lib/urnKinds.js';
import { APP_ROW_ACTS_PROVIDER, fullAppRowActs } from '../appRowActs.js';
import { gitHubMemoryGitFields } from '../../tools/gh/lib/memoryGitFields.js';
import { chatbotContainerParents } from '../../modules/chatbot/lib/containerParents.js';
import { loadTeamStoppedAndHeld } from './teamStoppedAndHeld.js';
import { fillPlatformForTests } from '../../modules/platform/test/fill.js';

// `platform`'s own fillers first, as they were registered first in this file: the order of a register's providers
// is the order they are filled in (`core`'s `urnKinds` lists `platform`, then `proj`). Platform's are in `platform/test/fill.ts`.
fillPlatformForTests();

// What `cleanDb` asks of the modules above `shared` (`shared/test/cleanupSteps.ts`), a register only this file fills.
// Each filler is a loader that `shared/test/helpers.ts` calls when it is loaded, so a step acts on the module instance
// a static import in that file would have bound, and a test's `vi.mock` of either module still applies.
testCleanupNeeds.provide('writesToFinish', 'analytics', async () => (await import('../../modules/analytics/lib/usageRecorder.js')).drainNodeUsage);
testCleanupNeeds.provide('stateToForget', 'billing', async () => (await import('../../modules/billing/lib/metering/priceCache.js')).clearPriceCache);

authNeeds.provide('userMergeOpenAlarmCount', 'proj', async (db, sourceId, targetId) => (await import('../../modules/proj/lib/agentTasks/userMergeAlarmCount.js')).userMergeOpenAlarmCount(db, sourceId, targetId));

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

// `core`'s answer slot `urnKinds`, `proj`'s list; `platform`'s is filled first, in `platform/test/fill.ts`, so the order is `platform`, then `proj`.
coreNeeds.provide('urnKinds', 'proj', projUrnKindList);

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

// `platform`'s three slots of `proj` (`platform/needs.ts`, "Three slots of `proj`"), the same way: `proj`'s own functions.
platformNeeds.provide('projectZero', 'proj', async () => {
  const m = await import('../../modules/proj/lib/agentTasks/projectZero.js');
  return Object.freeze({ ensureProjectZero: m.ensureProjectZero });
});
platformNeeds.provide('modelGroups', 'proj', async () => {
  const m = await import('../../modules/proj/lib/agentTasks/modelGroups.js');
  return Object.freeze({ effectiveModelGroups: m.effectiveModelGroups, matchingModelGroupNames: m.matchingModelGroupNames });
});

// `platform`'s slot `taskRefs` (hadron-server#7497), the same way: `proj`'s `resolveTaskRef`, loaded on the call.
platformNeeds.provide('taskRefs', 'proj', async () => {
  const m = await import('../../modules/proj/api/graphql/schema/resolvers.agentTask.js');
  return Object.freeze({ resolveTaskRef: m.resolveTaskRef });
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
projNeeds.provide('stoppedAndHeld', 'team', loadTeamStoppedAndHeld);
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

