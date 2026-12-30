/**
 * #9611 (class issue 1 of 5 under #1793): the one closed table of every root GraphQL field and every MCP tool with its rate
 * class, read by both entrances. The names and classes are Victor's inventory on #9606 (comment 8222957257); a test
 * (`src/composition/test/rateClassTable9611.test.ts`) fails for a field or tool that is not in it and for a row that names one
 * that no longer exists, so an unclassified operation is never unlimited (the promise on #1793).
 *
 * What a row's `state` says:
 * - `charged-here`: the entrance charges the call to `cls` (CREDENTIALS, this issue). Log-only: a call over the limit is
 *   answered as before.
 * - `own-check`: the resolver or tool charges itself today (33 rows); the entrance never charges it a second time.
 * - `own-limit-296`: its own fixed limit (hadron-internal#296); neither this issue nor a later class issue charges it.
 * - `waits-qaql`: waits for QAQL (a fleet-wide number for single operations); not charged yet.
 * - `not-charged-yet`: a later class issue (#9612 to #9615) charges it; it does no database work until then.
 * `cls` is the class the row belongs to; `OWN_LIMIT` is a fixed limit of its own, `PENDING` waits for question H2 of #9606.
 * Enforcing a class and changing a number are not here.
 */
import type { FieldClass } from './config.js';

export type RowClass = FieldClass | 'OWN_LIMIT' | 'PENDING';
export type RowState = 'charged-here' | 'own-check' | 'own-limit-296' | 'waits-qaql' | 'not-charged-yet';
export interface ClassRow { readonly cls: RowClass; readonly state: RowState }
/** `Tool` names carry their `amalit_` prefix at every call and none in the data below. */
export type OperationKind = 'Query' | 'Mutation' | 'Tool';

interface Group { state: RowState; cls: RowClass; queries?: string[]; mutations?: string[]; tools?: string[] }

const GROUPS: readonly Group[] = [
  { state: 'charged-here', cls: 'CREDENTIALS',
    mutations: [
      'acceptInvitation', 'approveMergeUsersConsent', 'createAgentWebhook', 'createAppKey', 'createUserApiKey',
      'regenerateAppKey', 'rotateAgentWebhook', 'startConnection', 'startImpersonation',
    ],
  },
  { state: 'own-check', cls: 'CREDENTIALS',
    mutations: [
      'beginMergeUsersConsent', 'issueSecretReadClient', 'revealSecret',
    ],
  },
  { state: 'waits-qaql', cls: 'CREDENTIALS',
    mutations: [
      'redeemLaunchGrant', 'redeemRelaunchGrant', 'reissueSessionCredential', 'resumeSession',
    ],
  },
  { state: 'own-limit-296', cls: 'OWN_LIMIT',
    queries: [
      'invitation',
    ],
    mutations: [
      'joinWaitingList', 'sendContactMessage',
    ],
  },
  { state: 'own-check', cls: 'OWN_LIMIT',
    mutations: [
      'judgeChatReply', 'recordPiiAccess', 'runChatTurn',
    ],
  },
  { state: 'own-check', cls: 'WRITES',
    mutations: [
      'createSecret', 'deleteSecret', 'setAppPiiAccessList', 'setAppSecurityReviewers', 'setSecretProtected',
      'updateSecret', 'withdrawSecretChangeRequest',
    ],
  },
  { state: 'own-check', cls: 'FAN_OUT_READS',
    queries: [
      'attachableMemories', 'effectiveAccesses', 'findNodes', 'findObjects', 'matchPaths', 'memoryLocSegments',
    ],
    tools: [
      'find_nodes', 'find_objects', 'match_paths',
    ],
  },
  { state: 'own-check', cls: 'OTHER_READS',
    queries: [
      'appPiiAccessList', 'appSecurityReviewers', 'deletedAppsWithPiiAccessRecord', 'mySecretReadClients',
      'mySecretReadClientsPage', 'piiAccessRecords', 'secret', 'secretEvents', 'secrets',
    ],
    tools: [
      'get_secret', 'list_secrets',
    ],
  },
  { state: 'not-charged-yet', cls: 'OUTBOUND',
    mutations: [
      'calendarCreateEvent', 'calendarDeleteEvent', 'calendarRespondToEvent', 'calendarUpdateEvent',
      'createSlackConnection', 'createTelegramConnection', 'createUserInvitation', 'emailSendDraft', 'exchangeReply',
      'exportNodeToGoogleDoc', 'importNode', 'inviteUser', 'pushMemoryToGit', 'testAiServiceConfig',
      'testExchangeConnection',
    ],
  },
  { state: 'not-charged-yet', cls: 'PENDING',
    mutations: [
      'emailCategorizeMessage', 'emailDeleteMessage', 'emailFlagMessage', 'emailMarkRead', 'emailSaveDraft',
      'emailUpdateDraft', 'exchangeMoveMessage',
    ],
  },
  { state: 'not-charged-yet', cls: 'FAN_OUT_READS',
    queries: [
      'accountUsageAccounts', 'accountUsageProjection', 'accountUseByWorker', 'actionRegisterIndex',
      'agentInstructions', 'agentServedBootPrompt', 'agentTaskList', 'agentTaskListPage', 'agentTaskTree',
      'agentTaskTreePage', 'aiSpend', 'appNodes', 'appNodesPage', 'calendarEvent', 'calendarEvents',
      'calendarSchedule', 'calendars', 'calendarsPage', 'channelMessageSearch', 'compiledPromptPartChanges',
      'dashboardWidgetData', 'dashboardWidgetDataPage', 'deleteWorkerPreview', 'driveFile', 'driveFileExport',
      'driveFiles', 'edges', 'effectiveAccess', 'exchangeFolders', 'exchangeFoldersPage', 'exchangeMessages',
      'globalSearch', 'mcpServerTools', 'mcpServerToolsPage', 'memoryEdges', 'memoryNodes', 'memoryUsageSummary',
      'memoryUsageSummaryPage', 'nodeBatch', 'nodeExport', 'orgBootPromptSigningPreview', 'previewAgentTaskMatch',
      'pullRequestReadiness', 'recoveryEdges', 'recoveryNodes', 'registerRoleCandidates', 'registerRolePick',
      'renderRunNode', 'reviewQualityReport', 'scopeExplain', 'selectedSkillFilePlan', 'sessionBootPrompt',
      'skillPlan', 'specBacklinksPage', 'specDocument', 'specUnresolvedReferencesPage', 'teamAvailability',
      'teamChatSearch', 'teamComposition', 'teamHealth', 'teamMetrics', 'teamRoster', 'teamUtilization',
      'teamWorkerLoad', 'usageActivity', 'validateMemory', 'verifyMemoryNodes', 'webPolls', 'webPollsPage',
      'workerHistoryCounts',
    ],
    mutations: [
      'planNodeMove', 'syncMemory',
    ],
    tools: [
      'agent_boot_prompt', 'agent_tasks', 'get_instructions', 'get_next_node', 'get_nodes', 'list_nodes',
      'list_recovery_edges', 'list_recovery_nodes', 'run_action', 'scope_explain', 'search', 'sync_graph', 'validate',
      'web_poll_list',
    ],
  },
  { state: 'not-charged-yet', cls: 'WRITES',
    mutations: [
      'acknowledgeAlarm', 'acknowledgeDeliveryBatches', 'acknowledgeWakes', 'acquireEditorLock',
      'addAgentTaskBlocker', 'addAgentTickerSubscription', 'addAgentToApp', 'addAgentToAppWithGrantReport',
      'addChannelMember', 'addMemoryMember', 'addMemoryToAgent', 'addOrgMember', 'adjustCredits',
      'advanceChannelReadState', 'allocateSpecNode', 'amendQuestion', 'answerQuestion', 'applyAgentTickerTemplates',
      'applyMemoryConfigTemplate', 'applyMemoryConfigTemplateToMemories', 'approveAutomation', 'approveMemoryNodes',
      'approveNode', 'askQuestion', 'assignAgentTask', 'assignHostWorker', 'assignReviewSeat', 'attachMemoryToApp',
      'authorizeContextResetStop', 'beginAssetUploadV2', 'blankGrantUseNote', 'cancelAgentTask', 'cancelAppRun',
      'cancelWebPoll', 'castWorker', 'changeWorkerAgent', 'claimContextReset', 'clearAgentAIConfig',
      'clearAgentTaskWaiting', 'clearAppAIConfig', 'clearNodeHistory', 'clearOwnerLimits', 'cloneAgent',
      'cloneAgentTask', 'cloneAgentWithGrantReport', 'cloneMemory', 'cloneNode', 'collectHostOperations',
      'compileAgentBootPrompt', 'compileAppAgentBootPrompt', 'compileWorkerBootPrompt', 'completeAssetUpload',
      'correctUsageCosts', 'createAgent', 'createAgentOrgGrant', 'createAgentOrgGrantWithGrantReport',
      'createAgentSchedule', 'createAgentTask', 'createAgentTasks', 'createAgentTickerTemplate',
      'createAiServiceConfig', 'createApp', 'createAppMemory', 'createAppUser', 'createAppWithGrantReport',
      'createAssetReferenceNode', 'createChannel', 'createChannelMessage', 'createComment', 'createConnectionGrant',
      'createDashboardWidgetPreset', 'createEdge', 'createGrant', 'createHomeAssistantInstance', 'createMcpServer',
      'createMemory', 'createMemoryConfigTemplate', 'createMemoryInApp', 'createMemoryShare',
      'createMemorySubscription', 'createNode', 'createNodeRoleRule', 'createObject', 'createOrganization',
      'createPrincipalGrant', 'createQuestionLog', 'createRegisterEntry', 'createResendSender', 'createResumeClaim',
      'createReviewNode', 'createRevision', 'createScope', 'createSpecNode', 'createTaskNode',
      'createTeamChatMessage', 'createTeamRole', 'createTicker', 'declineAutomation', 'deleteAgent',
      'deleteAgentModelGroup', 'deleteAgentRevision', 'deleteAgentSchedule', 'deleteAgentTickerTemplate',
      'deleteAgentWebhook', 'deleteAiServiceConfig', 'deleteApp', 'deleteAppModelGroup', 'deleteChannel',
      'deleteChat', 'deleteComment', 'deleteCommentThread', 'deleteDashboardWidgetPreset', 'deleteEdge',
      'deleteExchangeConnection', 'deleteHomeAssistantInstance', 'deleteMcpServer', 'deleteMemory',
      'deleteMemoryConfigTemplate', 'deleteMemoryShare', 'deleteMemorySubscription', 'deleteNode',
      'deleteNodeRevision', 'deleteNodeRoleRule', 'deleteObject', 'deleteOrganization', 'deleteRegisterEntry',
      'deleteResendSender', 'deleteScope', 'deleteSlackConnection', 'deleteTeamRole', 'deleteTelegramConnection',
      'deleteTicker', 'deleteUser', 'deleteUserApiKey', 'deleteWorker', 'detachMemoryFromApp',
      'disposeAgentTaskFinding', 'editComment', 'encryptMemory', 'endAgentSession', 'endAgentlessSession',
      'endSession', 'ensureAppMember', 'extractParentNodeToMemory', 'finishAgentTask', 'freezePullRequestHead',
      'giveHostLaunchConsent', 'grantApp', 'grantAppKeyScope', 'grantCredits', 'handBackAgentTask',
      'installAgentIntoApp', 'issueHostOperation', 'joinAgentTeamHost', 'joinApp', 'joinChannel', 'leaveApp',
      'leaveChannel', 'liftTeamStopSignal', 'linkDefectToPullRequest', 'linkGithubApp', 'linkMemoryToUser',
      'makeAgentTaskReady', 'markOwnTeamChatRead', 'mergeMemories', 'mergeNodes', 'mergeUsers', 'mintActionTickets',
      'moveNode', 'parkAgentTask', 'processChatResponse', 'publishAgentImport', 'publishAgentImportWithGrantReport',
      'publishRevision', 'purgeDeletedAgents', 'purgeUnansweredQuestion', 'reAdoptAutomation', 'reassignAgentTask',
      'recordAgentTaskProgress', 'recordAppAction', 'recordGrantUse', 'recordHostSweepRun',
      'recordNodeContentValidationReport', 'recordReadyCall', 'recordReviewVerdict', 'recordSessionOutcome',
      'recordTeamWork', 'recordUsage', 'registerContextResetRecovery', 'registerHost', 'registerSessionCheckpoint',
      'reinstallApp', 'reinstallAppWithGrantReport', 'rejectAgentTask', 'releaseAgentTaskExternalId',
      'releaseEditorLock', 'releaseWorker', 'removeAccountLogin', 'removeAgentFromApp', 'removeAgentImport',
      'removeAgentTaskBlocker', 'removeAgentTeamHost', 'removeAgentTickerSubscription', 'removeAppMember',
      'removeChannelMember', 'removeEdge', 'removeMemoryFromAgent', 'removeMemoryMember', 'removeOrgMember',
      'renameWorker', 'renumberSpec', 'reopenCommentThread', 'repairAgentSystemMemory', 'replaceSubtree',
      'replyToComment', 'reportAccountLoginExpiry', 'reportContextResetAgentStopped', 'reportContextResetCleared',
      'reportContextResetRelaunchFailed', 'reportContextResetRelaunched', 'reportExternalTasks',
      'reportHostOperation', 'reportHostSessionModel', 'requestGrantSelectionSignature', 'requestGrantSignature',
      'requestNodeSignature', 'reserveSpecCitation', 'resolveCommentThread', 'restartWorkerSession', 'restoreAsset',
      'restoreNode', 'restoreNodeRevision', 'restoreRevision', 'retireSpec', 'retireWorker', 'retractQuestionAnswer',
      'retryFailedEmbeddings', 'revokeAgentOrgGrant', 'revokeAgentSubscription', 'revokeAppGrant', 'revokeAppKey',
      'revokeAppKeyScope', 'revokeAutomationTeamSnapshotGrant', 'revokeConnectionGrant', 'revokeGrant',
      'revokePrincipalGrant', 'revokeUserApiKey', 'runTask', 'saveChatSummary', 'searchReplaceInNodes',
      'searchReplaceInSpecNodes', 'sendChatMessage', 'setAccountOwner', 'setAgentAssetUploadEnabled', 'setAgentBase',
      'setAgentBootPrompt', 'setAgentIndexRefs', 'setAgentModelGroup', 'setAgentTaskPriority',
      'setAgentTaskStallSchedule', 'setAgentTaskWaiting', 'setAgentTaskWeight', 'setAiModelPrice',
      'setAppAgentBootPrompt', 'setAppChatbotAiConfig', 'setAppDeliverySettings', 'setAppMainAgent',
      'setAppModelGroup', 'setAppProperties', 'setAppRoleList', 'setAppSweepMode', 'setAppTickerSettings',
      'setAssetPublicLink', 'setAutomationTeamSnapshotGrant', 'setDashboardWidgets', 'setHostResetContext',
      'setHostSetupSource', 'setHostWorkerAvailability', 'setHostWorkerTerminals', 'setMemoryAuthoredRemoteImages',
      'setMemorySourceToken', 'setModelFamilyAvailability', 'setOrgBootPromptSigning', 'setOwnerLimits',
      'setQuestionLogDeciders', 'setQuotaLimit', 'setRateLimitPolicy', 'setReviewSchedule',
      'setSaturationAlarmWakeRoles', 'setTeamPause', 'setTeamStopSignal', 'setUserApiKeyHidden',
      'setWorkerAvailability', 'setWorkerBootPrompt', 'setWorkerLeaveAlone', 'setWorkerLifecycle',
      'setWorkerOpenTaskLimit', 'setWorkerReportsTo', 'setWorkerWakeSettings', 'softDeleteAsset', 'startAgentSession',
      'startAgentTask', 'startChat', 'startSession', 'stopImpersonation', 'subscribeWorker', 'takeSessionCheckpoint',
      'transferMemoryOwnership', 'triggerAppRun', 'unassignHostWorker', 'uninstallAgentFromApp', 'uninstallApp',
      'unlinkGithubApp', 'unlockNodeRoleRule', 'unsubscribeWorker', 'updateAgent', 'updateAgentMemoryRole',
      'updateAgentSchedule', 'updateAgentTask', 'updateAgentTeamHost', 'updateAgentTickerTemplate',
      'updateAiServiceConfig', 'updateApp', 'updateChannel', 'updateChannelMember', 'updateChatTitle',
      'updateDashboardWidgetPreset', 'updateEdge', 'updateHomeAssistantInstance', 'updateMcpServer', 'updateMemory',
      'updateMemoryConfigTemplate', 'updateMemoryMemberRole', 'updateMemoryShareRole', 'updateMemorySubscription',
      'updateMyPolicy', 'updateMyProfile', 'updateNode', 'updateNodeData', 'updateNodeProperties',
      'updateNodeRevision', 'updateNodeRoleRule', 'updateNodes', 'updateObject', 'updateOrgGithubApp',
      'updateOrgMember', 'updateOrganization', 'updateRegisterEntry', 'updateResendSender', 'updateReviewNode',
      'updateScope', 'updateSession', 'updateSpecNode', 'updateTaskNode', 'updateTeamCollections', 'updateTeamRole',
      'updateTicker', 'updateUserRoles', 'updateWorker', 'withdrawGrant', 'withdrawGrantSigningRequest',
      'withdrawGrantSigningSelection', 'withdrawHostLaunchConsent', 'withdrawQuestion', 'withdrawReviewVerdict',
      'withdrawSigningRequest',
    ],
    tools: [
      'agent_set_base', 'agent_set_index_refs', 'agent_ticker_subscription_add', 'agent_ticker_subscription_remove',
      'amend_question', 'answer_question', 'ask_question', 'create_app_memory', 'create_comment', 'create_edge',
      'create_grant', 'create_memory', 'create_node', 'create_object', 'create_parent_node', 'create_review',
      'create_scope', 'create_task', 'delete_comment', 'delete_edge', 'delete_node', 'delete_object', 'delete_scope',
      'edit_comment', 'end_session', 'lock_memory', 'move_node', 're_adopt_automation', 'record_content_validation',
      'record_grant_use', 'reopen_comment_thread', 'replace_text', 'reply_to_comment', 'request_signature',
      'resolve_comment_thread', 'restore_node', 'retire_spec', 'retract_question_answer',
      'revoke_automation_team_snapshot_grant', 'run_task', 'set_asset_public_link',
      'set_automation_team_snapshot_grant', 'start_session', 'unlock_memory', 'update_edge', 'update_node',
      'update_node_data', 'update_nodes', 'update_object', 'update_review', 'update_scope', 'update_task',
      'web_poll_cancel', 'withdraw_question', 'withdraw_signing_request',
    ],
  },
  { state: 'not-charged-yet', cls: 'OTHER_READS',
    queries: [
      'accountLogins', 'action', 'actionTickets', 'agent', 'agentAssets', 'agentModelGroups', 'agentModelGroupsPage',
      'agentProcessList', 'agentProcessListPage', 'agentRevisions', 'agentSchedules', 'agentSubscriptions',
      'agentSubscriptionsPage', 'agentTask', 'agentTaskExternalIdChanges', 'agentTaskLint', 'agentTaskStallSchedule',
      'agentTasks', 'agentTasksPage', 'agentTeamEvents', 'agentTeamEventsPage', 'agentTeamHost', 'agentTeamHosts',
      'agentTeamHostsPage', 'agentTickerSubscriptions', 'agentTickerSubscriptionsPage', 'agentTickerTemplates',
      'agentWebhooks', 'agents', 'aiModelPrice', 'aiModelPrices', 'aiProviderEndpoints', 'aiServiceConfig',
      'aiServiceConfigs', 'app', 'appDeliverySettings', 'appGrants', 'appKeyScopeCatalogue', 'appKeys', 'appKeysPage',
      'appMemoryScope', 'appRoleLists', 'appRun', 'appRuns', 'appTickerSettings', 'appWorkerGrants', 'apps',
      'assetDownloadUrl', 'assets', 'attendeeRegister', 'attendeeRegisterPage', 'authContext', 'authenticationStatus',
      'automationApproval', 'automationApprovals', 'automationTeamSnapshotGrant', 'automationTeamSnapshotGrants',
      'castWorkerPreview', 'channel', 'channelMessages', 'channelReadState', 'channels', 'chatAiConfigChoices',
      'chatAiConfigChoicesPage', 'chatEffectiveToolChoice', 'chatHistory', 'chatHistoryPage', 'chatServedPrompts',
      'chatToolChoiceFor', 'chatTurnLimitMaximums', 'checkNodeSchema', 'comment', 'commentThreads',
      'compiledPromptProvenance', 'connectionFlow', 'connectionGrant', 'connectionGrants', 'contextReset',
      'creditBalance', 'creditLedgerEntries', 'dashboardWidgetPresets', 'dashboardWidgetPresetsPage',
      'dashboardWidgets', 'dashboardWidgetsPage', 'deliveryBatches', 'dueWakes', 'edge', 'effectiveActionPolicy',
      'effectiveModelGroups', 'effectiveModelGroupsPage', 'exchangeConnections', 'exchangeConnectionsPage',
      'externalTasksReport', 'grant', 'grantActions', 'grantSigningRequest', 'grantSigningSelection', 'grants',
      'heldWorkers', 'homeAssistantInstance', 'homeAssistantInstanceOps', 'homeAssistantInstances',
      'hostDesiredState', 'hostOperations', 'hostRegistrations', 'hostRegistrationsPage', 'hostSetup',
      'hostSweepRuns', 'hostSweepRunsPage', 'hostWorkerView', 'impersonationSession', 'impersonationSessions',
      'installMemory', 'latestAppRun', 'marketplaceAgents', 'marketplaceMemories', 'marketplaceOrganizations',
      'mcpServer', 'mcpServers', 'me', 'memories', 'memory', 'memoryAssets', 'memoryConfig', 'memoryConfigTemplate',
      'memoryConfigTemplates', 'memoryMembers', 'mergeUsersPreview', 'myAgentSubscriptions',
      'myAgentSubscriptionsPage', 'myApp', 'myChannelMembership', 'myChannels', 'myChats', 'myChatsPage', 'myGrants',
      'myHostLaunchConsents', 'myHostLaunchConsentsPage', 'myPasskeys', 'myPasskeysPage', 'mySignIns',
      'myUserApiKeys', 'myUserApiKeysPage', 'nextNode', 'node', 'nodeAuthoringCheck', 'nodeEdgeRemovals',
      'nodeEdgeRemovalsPage', 'nodeRevision', 'nodeRevisions', 'nodeRevisionsPage', 'nodeUsage', 'object',
      'orgBootPromptSigning', 'organization', 'organizations', 'ownerLimits', 'previewAgentSchedule',
      'previewAutomation', 'principalGrant', 'principalGrants', 'publicAgents', 'publicOrganization', 'question',
      'questionLog', 'questionLogs', 'questionLogsPage', 'questions', 'quotaCounters', 'rateLimitPolicies',
      'recoveryNode', 'registerEntries', 'registerEntry', 'resendSender', 'resendSenders', 'resolveAIConfig',
      'resolveAiServiceConfigs', 'resolveAiServiceConfigsPage', 'resolveUrn', 'saturationAlarmWakeRoles', 'scope',
      'scopes', 'secretChangeRequest', 'secretChangeRequests', 'secretChangeRequestsPage', 'serverInfo', 'session',
      'sessions', 'sessionsPage', 'signingRequest', 'slackConnection', 'slackConnections', 'teamChatMessages',
      'teamRoles', 'teamSpecSchema', 'teamStopSignals', 'teamWorkItems', 'telegramConnection', 'telegramConnections',
      'ticker', 'tickers', 'tickersPage', 'usageEvents', 'usageEventsPage', 'user', 'users', 'verifyNode',
      'verifyQuestion', 'worker', 'workerWakeSettings', 'workers',
    ],
    tools: [
      'agent_processes', 'agent_task_lint', 'agent_ticker_subscription_list', 'check_node_schema',
      'get_automation_team_snapshot_grant', 'get_comment', 'get_node', 'get_object', 'get_question',
      'get_recovery_node', 'get_run', 'get_signing_request', 'list_apps', 'list_automation_team_snapshot_grants',
      'list_comments', 'list_memories', 'list_question_logs', 'list_questions', 'list_scopes', 'preview_automation',
      'server_info', 'set_active_app', 'set_active_memory', 'set_active_org', 'set_active_scope', 'whoami',
    ],
  },
];

export const TOOL_PREFIX = 'amalit_';
const keyOf = (kind: OperationKind, name: string) => `${kind}.${name}`;

export function buildClassTable(groups: readonly Group[] = GROUPS): ReadonlyMap<string, ClassRow> {
  const table = new Map<string, ClassRow>();
  for (const g of groups) {
    const row: ClassRow = Object.freeze({ cls: g.cls, state: g.state });
    const add = (kind: OperationKind, names: string[] | undefined) => {
      for (const name of names ?? []) {
        const key = keyOf(kind, kind === 'Tool' ? TOOL_PREFIX + name : name);
        if (table.has(key)) throw new Error(`class table: ${key} is listed twice`);
        table.set(key, row);
      }
    };
    add('Query', g.queries);
    add('Mutation', g.mutations);
    add('Tool', g.tools);
  }
  return table;
}

export const CLASS_TABLE: ReadonlyMap<string, ClassRow> = buildClassTable();

/** Thrown for a name the table does not list: loud, never "unlimited" and never silently "not charged". */
export class UnclassifiedOperationError extends Error {
  constructor(readonly kind: OperationKind, readonly operation: string) {
    super(`rate class table: ${kind} ${operation} has no row (add it to src/modules/auth/lib/rateLimit/classTable.ts)`);
  }
}

/** The row of a root field (`Query` or `Mutation`) or of an MCP tool (`Tool`, with its `amalit_` prefix). */
export function classRowOf(kind: OperationKind, name: string, table: ReadonlyMap<string, ClassRow> = CLASS_TABLE): ClassRow {
  const row = table.get(keyOf(kind, name));
  if (!row) throw new UnclassifiedOperationError(kind, name);
  return row;
}

/** The class an entrance charges this operation to, or undefined when it charges nothing (every state but `charged-here`). */
export function chargedClassOf(kind: OperationKind, name: string, table?: ReadonlyMap<string, ClassRow>): FieldClass | undefined {
  const row = classRowOf(kind, name, table);
  return row.state === 'charged-here' ? (row.cls as FieldClass) : undefined;
}
