/**
 * The in-transaction hooks between modules, registered in one place (#6153).
 *
 * A hook lets a lower module run a higher module's writes inside its own transaction without importing it. The
 * ruling (Q4 of #6153, Holger 2026-12-04) admits one only where the other side can refuse the act or the caller
 * reads the result back; every other write into another module is an outbox row with a sweep. Each hook is listed
 * here by name, and a module cannot be deployed apart from another while a hook joins them.
 *
 * | Hook | Declared by | Handlers, in run order |
 * |---|---|---|
 * | `ownerRootRenamed` | `auth` (`lib/hooks/ownerRoot.ts`) | `core`, then `platform` |
 * | `usersMerged` | `auth` (`lib/hooks/ownerRoot.ts`) | `core`, then `platform` |
 *
 * The same holds for a module's typed register (`needs.ts`, decision D2 of the design discussion of #6153): the
 * lower module declares slots, and this file fills them. `auth`'s register is the first; the hook files above
 * predate it and keep their own form.
 *
 * | Slot of `auth` (`needs.ts`) | Filled by |
 * |---|---|
 * | `refuseReservedHandle` | `platform` (the team tag prefix) |
 * | `organizationsOnceNamed` | `core` (the alias map) |
 * | Asking the registry: `registryMode`, `reserveRoot`, `confirmRootInTx`, `reportRoot`, `releaseRoot`, `rootHolderServer`, `registryFeedSilent`, `accountLinkedServers`, and `erasePersonRegistryRows` (required) | `fed` (from its own `fill.ts`) |
 * | Deleting an owner, all required, in the order of a person's erasure: | |
 * | `ownerLedgerSnapshotFresh`, `detachOwnerFromLedger` | `billing` (the credit ledger) |
 * | `beforePersonMemoriesErased` | `core` (asks its own slot below for each memory) |
 * | `erasePersonOwnedData`, `releasePersonHoldsAndSessions`, `erasePersonConnections`, `erasePersonMemberships`, `erasePersonChatbotValues` (#6332), `deleteOwnerSecrets`, `endPersonGrants`, `removeOrganizationChatTools`, `removeOrganizationAgentMemoryLinks` | `platform` (which calls `core` for `core`'s tables) |
 * | A member leaves an organization, required: `endDepartedMemberGrants` | `platform` (the grants the person holds in that organization's Apps) |
 * | A person's access is reduced, required: `personAccessReduced` | `platform` (the session credentials of workers the person may no longer hold) |
 * | Is a worker session's credential live, required: `checkWorkerSessionCredential` | `platform` (the switch, the first switch-on, the session and its hold) |
 * | Is it still live inside an authorized transaction, required: `workerSessionCredentialLiveInTx` | `platform` (the same ends, under a share lock, writing nothing) |
 *
 * | Slot of `core` (`needs.ts`) | Filled by |
 * |---|---|
 * | `beforeMemoryRemoved` (required: the server does not start without it) | `platform` (a memory that contains a question is held) |
 * | `afterMemorySoftDeleted` (required, #8736) | `platform` (the Agents' links to a soft-deleted memory, and the chatbot values kept with it (#6332 A5), are removed in the delete's transaction) |
 * | `channelsOfMemory` (required, #8892) | `platform` (a memory's Channels: soft-deleted with it, moved by a merge with their chatbot values (#6332 A5), kept by a transfer, copied by a clone) |
 * | `beforeMemoryReconfigured` (required) | `platform` (a memory that contains a question log is never git-mirrored or encrypted) |
 * | `ownedNodeFamilies` (required) | `platform` (the boot-prompt family, then the question family, the message family and the chat-root family: what `core`'s generic node doors refuse, leave out of a copy, or leave out of a merge's fold; each family makes only some of these claims) |
 * | `nodesUsed` (an effect, several) | `analytics` (the usage record of a node read or written) |
 * | `nodesMoved` (an effect, several) | `tools/gh` (a committed move is mirrored into the memories' repositories) |
 * | `embeddingSpent` (an effect, optional) | `billing` (the usage unit of the platform's own embedding of a node) |
 * | `recordedCall` (an effect around a call, optional) | `team` (the use record of a host key's call) |
 * | `sharedDataFields` (an answer, optional) | `platform` (the fields the host Agent's extraction specs declare memory-wide) |
 * | `urnKinds` (an answer, several) | `platform`, then `proj` (the kinds of thing a URN can name that each owns; a type word is claimed once, checked here at the start) |
 * | `ownerKinds` (an answer, several) | `platform` (the App, then the Agent: the kinds of owner of a scope or a memory config template above `core`, the App also the context a scope name is resolved in; a word and a column are claimed once, checked here at the start) |
 * | `memoryAccessRules` (an answer the memory gate asks, required) | `platform` (its record of access rules: who manages a `system` memory's definition, the hold on a strict owner's memory made in an App, what a caller may do with an App's install memory, the locks a write's authority rests on, the App rules, the rules of the callers with no user, and who opens a `system` row's record; each rule loads its body on the call) |
 * | What a module above writes inside `core`'s memory doors, all required (the owner's ruling, Q3: A): | |
 * | `memoryEncryptedOnPromotion`, `memoryNodeEncrypted`, `memoryRowsEncrypted`, `memoryEncryptionHeldBack` | `platform` (a memory's chats: their state is sealed and their stored plaintext answers cleared when the memory is encrypted, in `core`'s transaction; a state that cannot be sealed refuses) |
 * | `beforeMemoryVisibilityChange`, `memoryVisibilityChanged` | `platform` (a PUBLIC Agent of the memory's own tenant refuses the narrowing, before and inside the transaction; then the Agent links the new visibility no longer justifies are soft-deleted in it) |
 * | `appRowActs` (an answer that takes locks and writes, required) | `platform+proj`, joined in `appRowActs.ts` (who acts on an `app` row's App for the asset link switch and its locks are `platform`'s; the record of an instructed act, a team event written in `core`'s transaction, is `proj`'s) |
 * | `memoryInheritance` (an answer the node reads ask, optional) | `platform` (what a memory inherits: an Agent's base chain, so a derived Agent's system memory reads its base's nodes; without it a read sees the memory's own nodes) |
 * | `mergedPropertyKeys` (an answer, optional) | `platform` (the key of a node's `properties` whose object patch merges member by member: `exports`, a task's skill exports keyed by host; without it a patch replaces every key whole) |
 * | `taskCreateExtras` (a record, optional) | `platform` (the task create's two extras: the edge that lists the task in an Agent's task list, and the skill export switched on; without it a create that asks for either is refused) |
 * | `containerParents` (a record, optional) | `chatbot` (the empty container parents a write adds above a chatbot Agent's conversation, stage or prompt node; without it a write adds no parent) |
 * | `agentListsTask` (an answer, required) | `platform` (whether an Agent's task list holds the task a worker's write names) |
 * | `installTarget` (a record, optional) | `platform` (where a write that names an App's install memory runs: the App's gates and authority, the installed and licensed Agent, the memory's creation on the first customisation; without it a write that names `install` is refused) |
 * | `actorGates` (a record, optional) | `platform` (whether a caller may read the worker or the session a projection names: the worker's profile read and the session read; without it a worker and a session are left out of every projection that names one) |
 * | `memoryGitFields` (an answer, required) | `tools/gh` (whether a value may be stored in a memory's Git source or one of its two branches: a GitHub repository address; a branch name `git` cannot read as an option) |
 * | `clientErrorMappings`, `toolRefusal` (answers, required) | the composition (`api/graphql/clientErrorMappings.ts`: the ordered classes of error that are a caller's refusal, whose classes every module raises; `mcp/toolRefusals.ts`: the MCP refusals `platform` and `fed` build) |
 *
 * One registration is neither a hook nor a slot: `platform`'s App-link judge and read-grant judge
 * (`platform/lib/appMemoryLinks.ts`) ask whether a person reads a memory in their own right
 * (`holdsContentReadIndependently`, `core`'s GraphQL read gate). Until #6153 S6 `core`'s helpers registered it when they
 * loaded, which made `core` import `platform`; this file registers it now (`registerLinkReader`), and the test setup
 * (`test/registerHooks.ts`) does the same for the tests.
 *
 * | Slot of the database client (`shared/integrations/db/needs.ts`), both required | Filled by |
 * |---|---|
 * | `authoredNodeFields` | `core` (which node fields make an authored edit) |
 * | `refusalOfDatabaseError` | `platform` (the refusal for a reference to a worker that no longer exists) |
 *
 * | Slot of `analytics` (`needs.ts`) | Filled by |
 * |---|---|
 * | `requestCountsAsActivity`, required | `platform` (whether a request counts as live activity of its session) |
 *
 * | Slot of `platform` (`needs.ts`) | Filled by |
 * |---|---|
 * | `runTools`, required | the composition (`lib/runner/tools/index.ts`: the run tools of every module) |
 * | `usageActivity`, required | `analytics` (the `usageActivity` query and its bucket-size guard, for the dashboard's widget) |
 * | `stopSignals`, `workerResets`, `launchGrants`, `generatedTickers`, `roleRepoAffinity`, `workerTerminal`, all required | `team` (its own functions, for a session start and a worker write; `workerResets` is also asked by `proj`'s task doors) |
 * | `teamHosts`, `hostKeyUseReads`, `postStamps`, `actionAnswers`, `pendingChecks`, all required | `team` (its own functions, for App key scopes, a team-chat post, the task-match instruction and the worker check status; `actionAnswers` is also asked by `proj`'s task doors) |
 * | `hostKeys`, required | `team` (which App keys are host keys, and the record of a host key's use; for the session write gate and `updateApp`, and for `proj`'s task doors) |
 * | `projectZero`, `modelGroups`, both required | `proj` (its own functions: the App's reserved project `AT0` made in `createApp`'s transaction, and the model groups a worker shows) |
 * | `taskRefs`, required | `proj` (its `resolveTaskRef`: the task a reference names, for the instruction and question-task doors) |
 *
 * | Slot of `proj` (`needs.ts`) | Filled by |
 * |---|---|
 * | `matcherTickSteps`, `stallTickSteps`, both required | `team` (its steps of the matcher tick and the stall tick, its own functions, each run by `proj` at its place in the pass) |
 * | `stoppedAndHeld`, required | `team` (which workers are stopped, held or launchable now, and the App's stop fence; its own functions and values) |
 * | `alarmDoors`, required | `team` (the host-lapse lock, the end of a live context reset with its stop lease, and the team's health, for the alarm and availability doors; its own functions) |
 * | `assigneeStops`, `assignmentLaunch`, `sessionEnds`, `contextResets`, `hostKeyDoors`, `eventPayloads`, all required | `team` (its own functions, called by `proj`'s task doors where they called them before, in the write's own transaction; #6890) |
 * | `registerAnswers`, required | `team` (the role task an action code maps to, for a task warning's codes, read as the caller; its own function) |
 *
 * Importing this module registers them. `registerOwnerRootHooks` is exported for a test that cleared them.
 */
import { registerOwnerRootRenamedHandler, registerUsersMergedHandler } from '../modules/auth/lib/hooks/ownerRoot.js';
import { coreOwnerRootRenamed, coreUsersMerged } from '../modules/core/lib/ownerRootHandlers.js';
import { platformOwnerRootRenamed, platformUsersMerged } from '../modules/platform/lib/ownerRootHandlers.js';
import { authNeeds } from '../modules/auth/needs.js';
import { readableUserMergeCollisions } from '../modules/platform/lib/userMergeCollisions.js';
import { userMergeOpenAlarmCount } from '../modules/proj/lib/agentTasks/userMergeAlarmCount.js';
import { markNeedsComposed } from '../shared/lib/needs.js';
import { refuseReservedTeamHandle } from '../modules/platform/lib/teamTagSnapshot.js';
import { coreNeeds } from '../modules/core/needs.js';
import { dbClientNeeds } from '../shared/integrations/db/needs.js';
import {
  platformNeeds, type GeneratedTickersNeed, type LaunchGrantsNeed, type RoleRepoAffinityNeed, type StopSignalsNeed,
  type UsageActivityRead, type WorkerResetsNeed, type WorkerTerminalNeed,
  type ActionAnswersNeed, type HostKeyUseReadsNeed, type HostKeysNeed, type ModelGroupsNeed, type PendingChecksNeed, type PostStampsNeed, type ProjectZeroNeed, type TaskRefsNeed, type TeamHostsNeed,
} from '../modules/platform/needs.js';
import { appStopSignalLive, coveringSignals, liveSql, lockStopFence, timeStoppedWorkers } from '../modules/team/lib/stopSignals/state.js';
import { reconcileStopCoverage } from '../modules/team/lib/stopSignals/lifecycle.js';
import { isWorkerResetting } from '../modules/team/lib/contextReset/contextReset.js';
import { consumeGrant, failOperation, launchForAssignment, loadLiveGrant, sameHold } from '../modules/team/lib/hostOperations/launch.js';
import {
  GeneratedAgentNotInstalledError, GeneratedNameTooLongError, GeneratedTickerLimitError, GeneratedTickerNameTakenError,
  endGeneratedTickersForWorker, instantiateAgentTickerTemplates, lockAgentTemplates, planGeneratedTickers,
} from '../modules/team/lib/tickers/agentTickerTemplates.js';
import { lockAppTickers } from '../modules/team/lib/tickers/appTickerLock.js';
import { alarmReasonsOf, enumReasons } from '../modules/team/lib/tickers/reasonViews.js';
import { loadAppRepoAffinity } from '../modules/team/lib/roleRepoAffinity.js';
import { workerTerminalView, type StoredWorkerTerminal } from '../modules/team/lib/workerTerminal.js';
import { isLiveTeamHost } from '../modules/team/lib/hostOperations/teamHosts.js';
import { ensureProjectZero } from '../modules/proj/lib/agentTasks/projectZero.js';
import { effectiveModelGroups, matchingModelGroupNames } from '../modules/proj/lib/agentTasks/modelGroups.js';
import { resolveTaskRef } from '../modules/proj/api/graphql/schema/resolvers.agentTask.js';
import { appKeyHostUses, appKeyHostUsesPage } from '../modules/team/api/graphql/schema/resolvers.hostOperation.js';
import { lockStampAuthority, wakeStampsFor } from '../modules/team/lib/tickers/postStamp.js';
import { askingAgentId } from '../modules/team/api/graphql/schema/resolvers.actionRegisterIndex.js';
import { resolveActionAnswer } from '../modules/team/lib/actionRegister/answer.js';
import { openRegisterAnswers } from '../modules/team/lib/actionRegister/answerCore.js';
import { loadPendingReasons } from '../modules/team/lib/tickers/checkPending.js';
import { analyticsNeeds } from '../modules/analytics/needs.js';
import {
  projNeeds, type AlarmDoors, type AssigneeStops, type AssignmentLaunch, type ContextResets, type EventPayloads, type HostKeyDoors,
  type MatcherTickSteps, type RegisterAnswers, type SessionEnds, type StallTickSteps, type StoppedAndHeld,
} from '../modules/proj/needs.js';
import { refuseStoppedAssignee } from '../modules/team/lib/stopSignals/enforce.js';
import { loadLaunchable, lockAppHostLapse, sweepLostHosts } from '../modules/team/lib/agentTasks/hosts.js';
import { sweepExpiredStopSignals } from '../modules/team/lib/stopSignals/sweep.js';
import { contextCapTick } from '../modules/team/lib/contextReset/capSweep.js';
import { startDesiredWorkers } from '../modules/team/lib/desiredState/desiredStart.js';
import { evaluateHostDelivery, heldWorkerSql } from '../modules/team/lib/agentTasks/hostDelivery.js';
import { evaluateDarkWorkers, eventPayloadFor, EXEMPT_PENDING } from '../modules/team/lib/agentTasks/darkWorker.js';
import { evaluateStaleSweeps } from '../modules/team/lib/agentTasks/sweepRuns.js';
import { evaluateTeamDark, teamHealthView } from '../modules/team/lib/agentTasks/teamDark.js';
import { evaluateRelaunchStuck } from '../modules/team/lib/agentTasks/relaunchStuck.js';
import { PENDING_SESSION_END_SQL, requestSessionEnd, sweepSessionEndRequests, withdrawSessionEndRequests } from '../modules/team/lib/hostOperations/sessionEnd.js';
import { sweepUnreportedHostOperations } from '../modules/team/lib/hostOperations/settle.js';
import { cancelLiveReset, holdForStopLease, requestContextResetSafely, sweepContextResets } from '../modules/team/lib/contextReset/contextReset.js';
import { attributedRequestActivity } from '../modules/platform/lib/requestActivity.js';
import { resolveRunTools } from './lib/runner/tools/index.js';
import { usageQueries } from '../modules/analytics/api/graphql/schema/resolvers.query.usage.js';
import { isUsageActivityBucketSize } from '../modules/analytics/lib/usageActivity.js';
import { workerReferenceError } from '../modules/platform/lib/workerReferenceError.js';
import { questionLogBeforeMemoryReconfigured, questionsBeforeMemoryRemoved } from '../modules/platform/lib/questions/memoryContainment.js';
import { platformOwnedNodeFamilies } from '../modules/platform/lib/ownedNodeFamilies.js';
import { recordNodeUsage } from '../modules/analytics/lib/usageRecorder.js';
import { mirrorMovedNodes } from '../tools/gh/integrations/github/nodesMovedFiller.js';
import { gitHubMemoryGitFields } from '../tools/gh/lib/memoryGitFields.js';
import { agentBaseInheritance } from '../modules/platform/lib/agentBaseInheritance.js';
import { skillExportMergedKeys } from '../modules/platform/lib/skilldoc/exportsMerge.js';
import { agentTaskCreateExtras } from '../modules/platform/lib/taskCreateExtras.js';
import { chatbotContainerParents } from '../modules/chatbot/lib/containerParents.js';
import { agentListsTask } from '../modules/platform/lib/agentListsTask.js';
import { appInstallTargetWrites } from '../modules/platform/lib/installTarget.js';
import { platformActorGates } from '../modules/platform/lib/actorGates.js';
import { recordEmbeddingSpend } from '../modules/billing/lib/metering/embeddingSpend.js';
import { keyEverHeldHostOperate, keyHostId, recordHostKeyUseApart, recordedKeyCall, runAsSelfRecordedKeyCall } from '../modules/team/lib/hostOperations/hostKey.js';
import { platformUrnKindList } from '../modules/platform/lib/urnKinds.js';
import { projUrnKindList } from '../modules/proj/lib/urnKinds.js';
import { urnKindsByWord } from '../modules/core/lib/urnKinds.js';
import { platformOwnerKindList } from '../modules/platform/lib/ownerKinds.js';
import { ownerKindsByWord } from '../modules/core/lib/ownerKinds.js';
import { declaredMemoryWideFields } from '../modules/platform/lib/declaredMemoryWideFields.js';
import { platformAccessRules } from '../modules/platform/lib/auth/memoryAccessRules.js';
import { chatEncryptionHeldBack, chatOfNodeEncrypted, chatsEncryptedOnPromotion } from '../modules/platform/lib/chatEncryption.js';
import { CLIENT_ERROR_MAPPINGS } from './api/graphql/clientErrorMappings.js';
import { moduleToolRefusal } from './mcp/toolRefusals.js';
import { removeAgentLinksOfOrganization } from '../modules/platform/lib/agentMemoryLinkCascade.js';
import { platformAfterMemorySoftDeleted } from '../modules/platform/lib/memorySoftDeleted.js';
import { platformChannelsOfMemory } from '../modules/platform/lib/channelsOfMemory.js';
import { agentLinksBeforeVisibilityChange, agentLinksOnVisibilityChanged } from '../modules/platform/lib/agentPublicCongruence.js';
import { registerOwnRightReader } from '../modules/platform/lib/appMemoryLinks.js';
import { APP_ROW_ACTS_PROVIDER, fullAppRowActs } from './appRowActs.js';
import { holdsContentReadIndependently } from '../modules/core/api/graphql/schema/resolvers.helpers.js';
import { endDepartedMemberGrants } from '../modules/platform/lib/grants/departure.js';
import { acceptWorkerSessionCredential, workerSessionCredentialLiveInTx, personAccessReduced } from '../modules/platform/lib/workerSessionCredential.js';
import { assertLedgerSnapshotFresh, detachOwnerFromLedger } from '../modules/billing/lib/metering/ledgerOwner.js';
import { fillCore, fillCoreAuthNeeds, fillCoreDbClientNeeds } from '../modules/core/fill.js';
import { fillFedSlots } from '../modules/fed/fill.js';
import {
  deleteOwnerSecrets, endPersonGrants, erasePersonConnections, erasePersonMemberships, erasePersonOwnedData,
  releasePersonHoldsAndSessions, removeOrganizationChatTools,
} from '../modules/platform/controller/operations/erasePersonData.js';
import { eraseChatbotValuesAboutPerson, sealChatbotValuesOfMemory } from '../modules/platform/lib/chatbotValues/store.js';

export function registerOwnerRootHooks(): void {
  registerOwnerRootRenamedHandler('core', coreOwnerRootRenamed);
  registerUsersMergedHandler('core', coreUsersMerged);
  registerOwnerRootRenamedHandler('platform', platformOwnerRootRenamed);
  registerUsersMergedHandler('platform', platformUsersMerged);
}

registerOwnerRootHooks();

/**
 * #5185: the link judge (`platform/lib/appMemoryLinks.ts`) asks `core`'s own-right read (#1349) for each attacher, and the
 * read-grant judge for each giver. Registered here, before any request or job runs, so neither imports a resolver and
 * `core` imports nothing of `platform`'s for it.
 */
export function registerLinkReader(): void {
  registerOwnRightReader(holdsContentReadIndependently as never);
}

registerLinkReader();

/** `auth`'s slots: QOJ's merge-preview collision answer is filled by platform and alarm count by proj; absent providers refuse the call. */
export function provideAuthNeeds(): void {
  authNeeds.provide('refuseReservedHandle', 'platform', refuseReservedTeamHandle);
  // `core`'s two slots here (`organizationsOnceNamed`, `beforePersonMemoriesErased`): `core` fills them itself (#6896).
  fillCoreAuthNeeds();
  authNeeds.provide('userMergeCollisions', 'platform', readableUserMergeCollisions);
  authNeeds.provide('userMergeOpenAlarmCount', 'proj', userMergeOpenAlarmCount);
  // Deleting an owner (`auth/needs.ts`, "Deleting an owner"): `auth` owns the transaction and asks each module for its part.
  authNeeds.provide('ownerLedgerSnapshotFresh', 'billing', assertLedgerSnapshotFresh);
  authNeeds.provide('erasePersonOwnedData', 'platform', erasePersonOwnedData);
  authNeeds.provide('releasePersonHoldsAndSessions', 'platform', releasePersonHoldsAndSessions);
  authNeeds.provide('erasePersonConnections', 'platform', erasePersonConnections);
  authNeeds.provide('erasePersonMemberships', 'platform', erasePersonMemberships);
  authNeeds.provide('erasePersonChatbotValues', 'platform', eraseChatbotValuesAboutPerson);
  authNeeds.provide('deleteOwnerSecrets', 'platform', deleteOwnerSecrets);
  authNeeds.provide('detachOwnerFromLedger', 'billing', detachOwnerFromLedger);
  authNeeds.provide('endPersonGrants', 'platform', endPersonGrants);
  authNeeds.provide('removeOrganizationChatTools', 'platform', removeOrganizationChatTools);
  authNeeds.provide('removeOrganizationAgentMemoryLinks', 'platform', async (tx, organizationId) => { await removeAgentLinksOfOrganization(tx, organizationId); });
  // A member leaves an organization (`auth/needs.ts`, "A member leaves an organization").
  authNeeds.provide('endDepartedMemberGrants', 'platform', endDepartedMemberGrants);
  // A person's access is reduced (`auth/needs.ts`, "A person's access is reduced").
  authNeeds.provide('personAccessReduced', 'platform', personAccessReduced);
  authNeeds.provide('checkWorkerSessionCredential', 'platform', acceptWorkerSessionCredential);
  // #7701 item 2: the same credential judged again inside an authorized transaction (`liveTxContext`).
  authNeeds.provide('workerSessionCredentialLiveInTx', 'platform', workerSessionCredentialLiveInTx);
  // `fed`'s registry slots, from its own `fill.ts` (amalit-server#8921).
  fillFedSlots();
}

/**
 * `core`'s slots (`core/needs.ts`). Required: the module above that can hold a memory against its removal, the one that
 * can hold it against a Git mirror or encryption, and the node families the modules above own. Effects: what follows a
 * node read or write, a committed move, an embedding's spend, and the use an App key's call makes of the key. An answer:
 * the kinds of thing a URN can name that the modules above own, and the data fields everyone in a memory shares. A
 * required answer: the access rules `core`'s memory gate asks.
 */
export function provideCoreNeeds(): void {
  coreNeeds.provide('beforeMemoryRemoved', 'platform', questionsBeforeMemoryRemoved);
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', questionLogBeforeMemoryReconfigured);
  coreNeeds.provide('ownedNodeFamilies', 'platform', platformOwnedNodeFamilies);
  coreNeeds.provide('nodesUsed', 'analytics', recordNodeUsage);
  coreNeeds.provide('nodesMoved', 'tools/gh', mirrorMovedNodes);
  coreNeeds.provide('embeddingSpent', 'billing', recordEmbeddingSpend);
  coreNeeds.provide('recordedCall', 'team', recordedKeyCall);
  coreNeeds.provide('urnKinds', 'platform', platformUrnKindList);
  coreNeeds.provide('urnKinds', 'proj', projUrnKindList);
  coreNeeds.provide('ownerKinds', 'platform', platformOwnerKindList);
  coreNeeds.provide('sharedDataFields', 'platform', declaredMemoryWideFields);
  coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
  // What a module above writes inside `core`'s memory doors (`core/needs.ts`): encryption, then a visibility change.
  coreNeeds.provide('memoryEncryptedOnPromotion', 'platform', chatsEncryptedOnPromotion);
  coreNeeds.provide('memoryNodeEncrypted', 'platform', chatOfNodeEncrypted);
  coreNeeds.provide('memoryRowsEncrypted', 'platform', sealChatbotValuesOfMemory);
  coreNeeds.provide('memoryEncryptionHeldBack', 'platform', chatEncryptionHeldBack);
  coreNeeds.provide('beforeMemoryVisibilityChange', 'platform', agentLinksBeforeVisibilityChange);
  coreNeeds.provide('afterMemorySoftDeleted', 'platform', platformAfterMemorySoftDeleted);
  // #8892: a memory's Channels go with the memory's delete, merge, transfer and clone (required).
  coreNeeds.provide('channelsOfMemory', 'platform', () => platformChannelsOfMemory);
  coreNeeds.provide('memoryVisibilityChanged', 'platform', agentLinksOnVisibilityChanged);
  // Who acts on an `app` row's App for the asset link switch, its locks, and the record of an instructed act (required).
  coreNeeds.provide('appRowActs', APP_ROW_ACTS_PROVIDER, fullAppRowActs);
  // Which Git source and branches a memory may be given: the integration's own check (required).
  coreNeeds.provide('memoryGitFields', 'tools/gh', gitHubMemoryGitFields);
  // Which errors are a caller's refusal, and the MCP refusals a module above builds (required; `core/needs.ts`, #6871).
  coreNeeds.provide('clientErrorMappings', 'composition', () => CLIENT_ERROR_MAPPINGS);
  coreNeeds.provide('toolRefusal', 'composition', moduleToolRefusal);
  // What a memory inherits: an Agent's base chain (optional; without it a read sees the memory's own nodes).
  coreNeeds.provide('memoryInheritance', 'platform', () => agentBaseInheritance);
  // Which keys of a node's `properties` merge member by member: the skill exports' key (optional; without it, none).
  coreNeeds.provide('mergedPropertyKeys', 'platform', skillExportMergedKeys);
  // The task create's two Agent extras: its task-list edge and its skill export (optional; without it either is refused).
  coreNeeds.provide('taskCreateExtras', 'platform', () => agentTaskCreateExtras);
  // The parents a write adds above a chatbot Agent's conversation, stage or prompt node (optional; without it, none).
  coreNeeds.provide('containerParents', 'chatbot', () => chatbotContainerParents);
  // Whether an Agent's task list holds the task a worker's write names (required).
  coreNeeds.provide('agentListsTask', 'platform', agentListsTask);
  // Where a write that names an App's install memory runs (optional; without it such a write is refused).
  coreNeeds.provide('installTarget', 'platform', () => appInstallTargetWrites);
  coreNeeds.provide('actorGates', 'platform', () => platformActorGates);
}

// The records below are frozen: every caller of a slot is handed the same object, and none may change it.
/** What fills `platform`'s slot `usageActivity`: `analytics`' query and guard, nothing added. */
const analyticsUsageActivity: UsageActivityRead = Object.freeze<UsageActivityRead>({
  query: (args, ctx) => usageQueries.usageActivity(null, args, ctx),
  isBucketSize: isUsageActivityBucketSize,
});

const teamStopSignals: StopSignalsNeed = Object.freeze({ lockStopFence, appStopSignalLive, reconcileStopCoverage });
const teamWorkerResets: WorkerResetsNeed = Object.freeze({ isWorkerResetting });
/** The launch grant decision (cor:agt:070:04) is these four functions of `team`, handed over as they are. */
const teamLaunchGrants: LaunchGrantsNeed = Object.freeze({ loadLiveGrant, sameHold, consumeGrant, failOperation });
const teamGeneratedTickers: GeneratedTickersNeed = Object.freeze({
  lockAppTickers, lockAgentTemplates, planGeneratedTickers, instantiateAgentTickerTemplates, endGeneratedTickersForWorker,
  enumReasons, alarmReasonsOf,
  GeneratedTickerLimitError, GeneratedAgentNotInstalledError, GeneratedTickerNameTakenError, GeneratedNameTooLongError,
});
const teamRoleRepoAffinity: RoleRepoAffinityNeed = Object.freeze({ loadAppRepoAffinity });
const teamHostsRecord: TeamHostsNeed = Object.freeze({ isLiveTeamHost });
const teamHostKeyUseReads: HostKeyUseReadsNeed = Object.freeze({ appKeyHostUses, appKeyHostUsesPage });
const teamPostStamps: PostStampsNeed = Object.freeze({ lockStampAuthority, wakeStampsFor });
const teamActionAnswers: ActionAnswersNeed = Object.freeze({ askingAgentId, resolveActionAnswer });
const teamPendingChecks: PendingChecksNeed = Object.freeze({ loadPendingReasons });
const projProjectZero: ProjectZeroNeed = Object.freeze({ ensureProjectZero });
const projModelGroups: ModelGroupsNeed = Object.freeze({ effectiveModelGroups, matchingModelGroupNames });
const projTaskRefs: TaskRefsNeed = Object.freeze({ resolveTaskRef });
const teamHostKeys: HostKeysNeed = Object.freeze({ keyEverHeldHostOperate, recordHostKeyUseApart, recordedKeyCall });
/** `workers.terminal` is JSON that only `team` writes; the filler names its type and does nothing else. */
const teamWorkerTerminal: WorkerTerminalNeed = Object.freeze<WorkerTerminalNeed>({
  workerTerminalView: (stored) => workerTerminalView(stored as StoredWorkerTerminal | null | undefined),
});

/**
 * `platform`'s slot (`platform/needs.ts`), required: which run tools this server has. The list is the composition's
 * because it joins the tools of `platform`, `proj` and `tools/gh`, so the composition is the provider it names. The
 * test setup fills the slot under the same name (`test/registerHooks.ts`).
 */
export function providePlatformNeeds(): void {
  platformNeeds.provide('runTools', 'composition', async (names) => resolveRunTools(names));
  // The dashboard's usage widget runs `analytics`' own query with the caller's context, passed on unchanged: the
  // query's memory read gate judges the caller (`platform/needs.ts`, "`usageActivity`").
  platformNeeds.provide('usageActivity', 'analytics', () => analyticsUsageActivity);
  // What a session start and a worker write ask of `team` (`platform/needs.ts`, "The six slots of `team`"): each
  // record below holds `team`'s own functions, so the call runs on the client the caller hands it, in the caller's
  // transaction, with the locks `team`'s function takes and no other.
  platformNeeds.provide('stopSignals', 'team', async () => teamStopSignals);
  platformNeeds.provide('workerResets', 'team', async () => teamWorkerResets);
  platformNeeds.provide('launchGrants', 'team', async () => teamLaunchGrants);
  platformNeeds.provide('generatedTickers', 'team', async () => teamGeneratedTickers);
  platformNeeds.provide('roleRepoAffinity', 'team', async () => teamRoleRepoAffinity);
  platformNeeds.provide('workerTerminal', 'team', async () => teamWorkerTerminal);
  // Five more (`platform/needs.ts`, "Five more slots of `team`"): `team`'s own functions again. Four of them judge
  // or lock for the caller, on the context and the transaction `platform` hands on unchanged.
  platformNeeds.provide('teamHosts', 'team', async () => teamHostsRecord);
  platformNeeds.provide('hostKeyUseReads', 'team', async () => teamHostKeyUseReads);
  platformNeeds.provide('postStamps', 'team', async () => teamPostStamps);
  platformNeeds.provide('actionAnswers', 'team', async () => teamActionAnswers);
  platformNeeds.provide('pendingChecks', 'team', async () => teamPendingChecks);
  // Host keys (`platform/needs.ts`, "`hostKeys`"): `team`'s three functions as they are. `recordedKeyCall` is the
  // one `core`'s slot `recordedCall` is filled with above, so one call is one use row whichever module's door ran it.
  platformNeeds.provide('hostKeys', 'team', async () => teamHostKeys);
  // `proj`'s three slots (`platform/needs.ts`, "Three slots of `proj`"): its own functions as they are, on the client the caller hands them.
  platformNeeds.provide('projectZero', 'proj', async () => projProjectZero);
  platformNeeds.provide('modelGroups', 'proj', async () => projModelGroups);
  // `taskRefs` (`platform/needs.ts`, "`taskRefs`"): `proj`'s `resolveTaskRef` as it is (hadron-server#7497).
  platformNeeds.provide('taskRefs', 'proj', async () => projTaskRefs);
}

/**
 * `analytics`' slot (`analytics/needs.ts`), required: whether a request counts as live activity of the session it is
 * attributed to. Sessions are `platform`'s, so the judgment is.
 */
export function provideAnalyticsNeeds(): void {
  analyticsNeeds.provide('requestCountsAsActivity', 'platform', attributedRequestActivity);
}

/**
 * `team`'s steps of the matcher tick, its own functions as they are (`proj/needs.ts`). The three records of this block are
 * built on the call, as the test setup builds them (`test/registerHooks.ts`), not at module load: a binding read at load
 * is a snapshot, one read on the call is the file's own value.
 */
const buildTeamMatcherTickSteps = (): MatcherTickSteps => Object.freeze<MatcherTickSteps>({
  sweepLostHosts, sweepExpiredStopSignals, contextCapTick, startDesiredWorkers,
});
/** `team`'s steps of the stall tick, its own functions as they are (`proj/needs.ts`). */
const buildTeamStallTickSteps = (): StallTickSteps => Object.freeze<StallTickSteps>({
  evaluateHostDelivery, evaluateDarkWorkers, evaluateStaleSweeps, evaluateTeamDark, evaluateRelaunchStuck,
  sweepSessionEndRequests, sweepUnreportedHostOperations, sweepContextResets,
});
/**
 * `team`'s answers about stopped and held workers, its own functions and values as they are (`proj/needs.ts`, #6889).
 * `exemptPending` is a copy: `ReadonlySet` is a type, and `team`'s own `EXEMPT_PENDING` is not for `proj` to change.
 */
const buildTeamStoppedAndHeld = (): StoppedAndHeld => Object.freeze<StoppedAndHeld>({
  lockStopFence, coveringSignals, timeStoppedWorkers, liveSql, pendingSessionEndSql: PENDING_SESSION_END_SQL, heldWorkerSql,
  loadLaunchable, loadPendingReasons, exemptPending: new Set(EXEMPT_PENDING),
});
/** What the alarm and availability doors ask of `team`, its own functions as they are (`proj/needs.ts`, #6888). */
const teamAlarmDoors: AlarmDoors = Object.freeze<AlarmDoors>({ lockAppHostLapse, cancelLiveReset, holdForStopLease, teamHealthView });
/** `team`'s calls of `proj`'s task doors, its own functions as they are (`proj/needs.ts`, "The task doors' slots", #6890). */
const teamAssigneeStops: AssigneeStops = Object.freeze<AssigneeStops>({ refuseStoppedAssignee });
const teamAssignmentLaunch: AssignmentLaunch = Object.freeze<AssignmentLaunch>({ launchForAssignment });
const teamSessionEnds: SessionEnds = Object.freeze<SessionEnds>({ requestSessionEnd, withdrawSessionEndRequests });
const teamContextResets: ContextResets = Object.freeze<ContextResets>({ requestContextResetSafely });
const teamHostKeyDoors: HostKeyDoors = Object.freeze<HostKeyDoors>({ keyHostId, runAsSelfRecordedKeyCall });
const teamEventPayloads: EventPayloads = Object.freeze<EventPayloads>({ eventPayloadFor });

/** `team`'s action register as a task warning asks it, its own function as it is (`proj/needs.ts`, #6891). */
const teamRegisterAnswers: RegisterAnswers = Object.freeze<RegisterAnswers>({ openRegisterAnswers });

/**
 * `proj`'s slots (`proj/needs.ts`), all required: the steps of `team` that `proj`'s matcher tick and stall tick run,
 * each at its place in the pass (hadron-server#6887), `team`'s answers about stopped and held workers
 * (hadron-server#6889), what the alarm and availability doors ask of `team` (hadron-server#6888), the register answer
 * of a task warning (hadron-server#6891), and `team`'s calls of `proj`'s task doors (hadron-server#6890). The test
 * setup fills them under the same name (`test/registerHooks.ts`).
 */
export function provideProjNeeds(): void {
  projNeeds.provide('matcherTickSteps', 'team', async () => buildTeamMatcherTickSteps());
  projNeeds.provide('stallTickSteps', 'team', async () => buildTeamStallTickSteps());
  projNeeds.provide('stoppedAndHeld', 'team', async () => buildTeamStoppedAndHeld());
  projNeeds.provide('alarmDoors', 'team', async () => teamAlarmDoors);
  projNeeds.provide('registerAnswers', 'team', async () => teamRegisterAnswers);
  projNeeds.provide('assigneeStops', 'team', async () => teamAssigneeStops);
  projNeeds.provide('assignmentLaunch', 'team', async () => teamAssignmentLaunch);
  projNeeds.provide('sessionEnds', 'team', async () => teamSessionEnds);
  projNeeds.provide('contextResets', 'team', async () => teamContextResets);
  projNeeds.provide('hostKeyDoors', 'team', async () => teamHostKeyDoors);
  projNeeds.provide('eventPayloads', 'team', async () => teamEventPayloads);
}

/** The database client's two required slots (`shared/integrations/db/needs.ts`): what it does for a module on every write. */
export function provideDbClientNeeds(): void {
  // `authoredNodeFields`: `core` fills it itself (#6896).
  fillCoreDbClientNeeds();
  dbClientNeeds.provide('refusalOfDatabaseError', 'platform', workerReferenceError);
}

/**
 * The modules that fill their own slots (#6896; D7: the providing module fills them itself), each under its name. A
 * module's `fill` lives in its `fill.ts`, which its `module.ts` re-exports as the manifest's `fill`: this file imports
 * the `fill.ts`, not the manifest, because it is the first import of every stand-alone script and the manifest loads
 * the module's jobs, routes and resolvers. `src/composition/test/moduleFills6896.test.ts` keeps this list and the
 * manifests' `fill` in step.
 */
export const moduleFills: Readonly<Record<string, () => void>> = { core: fillCore, fed: fillFedSlots };

/**
 * Fills every register, in this order: the composition's fills of `auth`, `core`, `platform`, `analytics`, `proj` and
 * the database client, then each module's own fill in list order. `provideAuthNeeds()` and `provideDbClientNeeds()`
 * also ask `core` (and `provideAuthNeeds()` also `fed`) for its part, so a test that empties one of those registers and calls the function gets the whole
 * register back; at start that part is filled twice, and the second fill replaces each function with itself
 * (`provide` keeps a provider's place). Exported for the pin of the fill order (`moduleFills6896.test.ts`).
 */
export function fillRegisters(): void {
  provideAuthNeeds();
  provideCoreNeeds();
  providePlatformNeeds();
  provideAnalyticsNeeds();
  provideProjNeeds();
  provideDbClientNeeds();
  for (const fill of Object.values(moduleFills)) fill();
}

fillRegisters();

// Every register is filled: from here on a slot may be read (`shared/lib/needs.ts`). A process that never gets here
// and reads a slot is refused, so an optional slot's default is never the answer of a script that forgot this file.
markNeedsComposed();

// A URN's type word names one kind of thing: the server does not start when two kinds claim one word (`core/needs.ts`,
// "What a URN can name"). `resolveUrn` refuses the same at every read.
urnKindsByWord();

// A word and an owner column name one kind of owner of a scope or a template: the server does not start when two kinds
// claim one, or a kind claims a word `core` answers itself (`core/needs.ts`, "What can own a scope or a template").
// Every door refuses the same at its read.
ownerKindsByWord();
