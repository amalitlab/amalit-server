/**
 * What `team` provides to the registers below it, for a test at the `all` level (hadron-server#6897, PR 3c): `core`'s
 * `recordedCall`, `platform`'s twelve slots of `team` and `proj`'s twelve, under the composition's names
 * (`src/composition/hooks.ts`). A filler belongs to the module that PROVIDES it. `team` is the top of the order, so this
 * file imports no other module above `proj`.
 *
 * **Order:** `fillAboveCore.ts` calls `fillTeamForTests()` after `platform`'s and `proj`'s fillers. No slot of these has
 * two providers, so the order among them does not change a result.
 *
 * The rule of the setup holds: **a filler loads its module when first called, never when this file is imported**, because
 * a module a setup file imports is evaluated before a test's `vi.mock` calls take effect. The one `beforeAll` here (at the top of the
 * file) loads `team`'s recorder before the first test of each file, when that file's mocks are in place.
 */
import { beforeAll } from 'vitest';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../../shared/test/coldImportHookTimeout.js';
import { coreNeeds, type CoreNeeds } from '../../core/needs.js';
import { platformNeeds, type WorkerTerminalNeed } from '../../platform/needs.js';
import {
  projNeeds, type AlarmDoors, type AssigneeStops, type AssignmentLaunch, type ContextResets, type EventPayloads, type HostKeyDoors,
  type MatcherTickSteps, type RegisterAnswers, type SessionEnds, type StallTickSteps, type WakeBudget,
} from '../../proj/needs.js';
import { loadStoppedAndHeld } from './stoppedAndHeld.js';

// `core`'s slot `recordedCall`, under the composition's name. It wraps a door's call, so a filler that loaded its module
// first would start the call later than a server does; and a module this file imports is evaluated before a test's
// mocks apply. So `team`'s recorder is loaded by the one hook below, before the first test of each file. The hook and
// its state sit at the top of the file, not in `fillTeamForTests()`: a call to the filler inside a test (where a hook
// does not fire) or a second call registers no second hook, and every fill reads the one recorder (#8046 F1).
let recordedKeyCall: CoreNeeds['recordedCall'] | null = null;

beforeAll(async () => {
  recordedKeyCall = (await import('../lib/hostOperations/hostKey.js')).recordedKeyCall;
}, COLD_IMPORT_HOOK_TIMEOUT_MS);

export function fillTeamForTests(): void {
  coreNeeds.provide('recordedCall', 'team', (db, caller, use, call, countOf) => {
    if (recordedKeyCall === null) {
      throw new Error(
        "core's slot recordedCall was called before the test setup loaded team's recorder (src/modules/team/test/fill.ts " +
          'loads it before the first test of a file). Call the door from a test or a hook, not while the file is collected.',
      );
    }
    return recordedKeyCall(db, caller, use, call, countOf);
  });

  // `platform`'s six slots of `team` (`platform/needs.ts`, "The six slots of `team`"), under the composition's name.
  // Every record the setup hands to a slot of `platform` is frozen, as the composition's are: a test that changed one
  // would pass here and throw on a server.
  // Each loads `team`'s file on the call and hands over its functions as they are, as the composition does
  // (`hooks.ts`, `providePlatformNeeds`); the slots answer with a promise for this reason.
  platformNeeds.provide('stopSignals', 'team', async () => {
    const state = await import('../lib/stopSignals/state.js');
    const lifecycle = await import('../lib/stopSignals/lifecycle.js');
    return Object.freeze({
      lockStopFence: state.lockStopFence, appStopSignalLive: state.appStopSignalLive,
      reconcileStopCoverage: lifecycle.reconcileStopCoverage,
    });
  });
  platformNeeds.provide('workerResets', 'team', async () => {
    const m = await import('../lib/contextReset/contextReset.js');
    return Object.freeze({ isWorkerResetting: m.isWorkerResetting });
  });
  platformNeeds.provide('launchGrants', 'team', async () => {
    const m = await import('../lib/hostOperations/launch.js');
    return Object.freeze({ loadLiveGrant: m.loadLiveGrant, sameHold: m.sameHold, consumeGrant: m.consumeGrant, failOperation: m.failOperation });
  });
  platformNeeds.provide('generatedTickers', 'team', async () => {
    const templates = await import('../lib/tickers/agentTickerTemplates.js');
    const lock = await import('../lib/tickers/appTickerLock.js');
    const views = await import('../lib/tickers/reasonViews.js');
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
    const m = await import('../lib/roleRepoAffinity.js');
    return Object.freeze({ loadAppRepoAffinity: m.loadAppRepoAffinity });
  });
  platformNeeds.provide('workerTerminal', 'team', async () => {
    const m = await import('../lib/workerTerminal.js');
    return Object.freeze<WorkerTerminalNeed>({ workerTerminalView: (stored) => m.workerTerminalView(stored as Parameters<typeof m.workerTerminalView>[0]) });
  });

  // `platform`'s five more slots of `team` (`platform/needs.ts`, "Five more slots of `team`"), the same way.
  platformNeeds.provide('teamHosts', 'team', async () => {
    const m = await import('../lib/hostOperations/teamHosts.js');
    return Object.freeze({ isLiveTeamHost: m.isLiveTeamHost });
  });
  platformNeeds.provide('hostKeyUseReads', 'team', async () => {
    const m = await import('../api/graphql/schema/resolvers.hostOperation.js');
    return Object.freeze({ appKeyHostUses: m.appKeyHostUses, appKeyHostUsesPage: m.appKeyHostUsesPage });
  });
  platformNeeds.provide('postStamps', 'team', async () => {
    const m = await import('../lib/tickers/postStamp.js');
    return Object.freeze({ lockStampAuthority: m.lockStampAuthority, wakeStampsFor: m.wakeStampsFor });
  });
  platformNeeds.provide('actionAnswers', 'team', async () => {
    const index = await import('../api/graphql/schema/resolvers.actionRegisterIndex.js');
    const answer = await import('../lib/actionRegister/answer.js');
    return Object.freeze({ askingAgentId: index.askingAgentId, resolveActionAnswer: answer.resolveActionAnswer });
  });
  platformNeeds.provide('pendingChecks', 'team', async () => {
    const m = await import('../lib/tickers/checkPending.js');
    return Object.freeze({ loadPendingReasons: m.loadPendingReasons });
  });

  // `platform`'s slot `hostKeys` (`platform/needs.ts`, "`hostKeys`"), the same way: `team`'s own three functions.
  platformNeeds.provide('hostKeys', 'team', async () => {
    const m = await import('../lib/hostOperations/hostKey.js');
    return Object.freeze({ keyEverHeldHostOperate: m.keyEverHeldHostOperate, recordHostKeyUseApart: m.recordHostKeyUseApart, recordedKeyCall: m.recordedKeyCall });
  });

  // `proj`'s two slots (`proj/needs.ts`, hadron-server#6887), the same way: `team`'s steps of the matcher tick and the
  // stall tick, its own functions, loaded on the call, so a test that mocks one of `team`'s files gets its mock.
  projNeeds.provide('matcherTickSteps', 'team', async () => {
    const hosts = await import('../lib/agentTasks/hosts.js');
    const stopSweep = await import('../lib/stopSignals/sweep.js');
    const capSweep = await import('../lib/contextReset/capSweep.js');
    const desired = await import('../lib/desiredState/desiredStart.js');
    return Object.freeze<MatcherTickSteps>({
      sweepLostHosts: hosts.sweepLostHosts, sweepExpiredStopSignals: stopSweep.sweepExpiredStopSignals,
      contextCapTick: capSweep.contextCapTick, startDesiredWorkers: desired.startDesiredWorkers,
    });
  });
  projNeeds.provide('stallTickSteps', 'team', async () => {
    const hostDelivery = await import('../lib/agentTasks/hostDelivery.js');
    const darkWorker = await import('../lib/agentTasks/darkWorker.js');
    const sweepRuns = await import('../lib/agentTasks/sweepRuns.js');
    const teamDark = await import('../lib/agentTasks/teamDark.js');
    const relaunch = await import('../lib/agentTasks/relaunchStuck.js');
    const sessionEnd = await import('../lib/hostOperations/sessionEnd.js');
    const settle = await import('../lib/hostOperations/settle.js');
    const contextReset = await import('../lib/contextReset/contextReset.js');
    return Object.freeze<StallTickSteps>({
      evaluateHostDelivery: hostDelivery.evaluateHostDelivery, evaluateDarkWorkers: darkWorker.evaluateDarkWorkers,
      evaluateStaleSweeps: sweepRuns.evaluateStaleSweeps, evaluateTeamDark: teamDark.evaluateTeamDark,
      evaluateRelaunchStuck: relaunch.evaluateRelaunchStuck, sweepSessionEndRequests: sessionEnd.sweepSessionEndRequests,
      sweepUnreportedHostOperations: settle.sweepUnreportedHostOperations, sweepContextResets: contextReset.sweepContextResets,
    });
  });
  // `proj`'s slot `stoppedAndHeld` (hadron-server#6889), the same way: `team`'s own functions and values, loaded on the call.
  projNeeds.provide('stoppedAndHeld', 'team', loadStoppedAndHeld);
  // `proj`'s slot `alarmDoors` (hadron-server#6888), the same way: `team`'s own functions, loaded on the call.
  projNeeds.provide('alarmDoors', 'team', async () => {
    const hosts = await import('../lib/agentTasks/hosts.js');
    const contextReset = await import('../lib/contextReset/contextReset.js');
    const teamDark = await import('../lib/agentTasks/teamDark.js');
    return Object.freeze<AlarmDoors>({
      lockAppHostLapse: hosts.lockAppHostLapse, cancelLiveReset: contextReset.cancelLiveReset,
      holdForStopLease: contextReset.holdForStopLease, teamHealthView: teamDark.teamHealthView,
    });
  });
  // `proj`'s slot `registerAnswers` (hadron-server#6891), the same way: `team`'s own function, loaded on the call.
  projNeeds.provide('registerAnswers', 'team', async () => {
    const answerCore = await import('../lib/actionRegister/answerCore.js');
    return Object.freeze<RegisterAnswers>({ openRegisterAnswers: answerCore.openRegisterAnswers });
  });

  // `proj`'s task-door slots (hadron-server#6890), the same way: `team`'s own functions, loaded on the call, so a test
  // that mocks one of `team`'s files (the launch, the session end) gets its mock at the task door too.
  projNeeds.provide('assigneeStops', 'team', async () => {
    const enforce = await import('../lib/stopSignals/enforce.js');
    return Object.freeze<AssigneeStops>({ refuseStoppedAssignee: enforce.refuseStoppedAssignee });
  });
  projNeeds.provide('wakeBudget', 'team', async () => {
    const dueWakes = await import('../lib/tickers/dueWakes.js');
    return Object.freeze<WakeBudget>({ lockWakeBudget: dueWakes.lockWakeBudget });
  });
  projNeeds.provide('assignmentLaunch', 'team', async () => {
    const launch = await import('../lib/hostOperations/launch.js');
    return Object.freeze<AssignmentLaunch>({ launchForAssignment: launch.launchForAssignment });
  });
  projNeeds.provide('sessionEnds', 'team', async () => {
    const sessionEnd = await import('../lib/hostOperations/sessionEnd.js');
    return Object.freeze<SessionEnds>({ requestSessionEnd: sessionEnd.requestSessionEnd, withdrawSessionEndRequests: sessionEnd.withdrawSessionEndRequests });
  });
  projNeeds.provide('contextResets', 'team', async () => {
    const contextReset = await import('../lib/contextReset/contextReset.js');
    return Object.freeze<ContextResets>({ requestContextResetSafely: contextReset.requestContextResetSafely });
  });
  projNeeds.provide('hostKeyDoors', 'team', async () => {
    const hostKey = await import('../lib/hostOperations/hostKey.js');
    return Object.freeze<HostKeyDoors>({ keyHostId: hostKey.keyHostId, runAsSelfRecordedKeyCall: hostKey.runAsSelfRecordedKeyCall });
  });
  projNeeds.provide('eventPayloads', 'team', async () => {
    const darkWorker = await import('../lib/agentTasks/darkWorker.js');
    return Object.freeze<EventPayloads>({ eventPayloadFor: darkWorker.eventPayloadFor });
  });
}
