/**
 * amalit-server#9611 (class issue 1 of 5 under #1793; field inventory #9606): the ONE closed table that names every root GraphQL
 * field and every MCP tool with its rate class. Both entrances read it: the GraphQL endpoint (`withRootFieldClassCharge`) and the
 * MCP tool gate (`chargeToolClass`). A test fails when a field or tool of the schema or the tool list is not here, and when this
 * names one that no longer exists, so no operation is ever unclassified (the promise on #1793).
 *
 * `status`:
 * - `charged`: this table's entrance charges it, one admission per call (per alias in GraphQL), counted by person or App, key and
 *   address. Count-only (#9611's amendment): a call over the limit gets the answer it had before, whatever the class's mode on a
 *   server; an unreadable policy store refuses a closed class (CREDENTIALS, OUTBOUND) and serves a count-only row of a busy one.
 * - `own-check`: charged today by a check of its own, in the resolver; the entrances never charge it a second time.
 * - `elsewhere`: charged by a limit of its own that another issue builds; a class never charges it, so none counts it twice.
 * - `not-charged-yet`: a read called on a timer, held until its counting cost is measured (#9615). A lookup is in memory:
 *   such a call does no database work.
 *
 * The nine WRITES calls a host's poller makes on a timer are `charged`, count-only (#9868; they were held until their counting cost
 * was measured, #9614). While the class is LOG_ONLY and memory counting runs, a counted call is an addition in memory: no statement, no
 * lock, no wait (measured with 41 callers of one person, in runs of 369, 1 107 and 11 070 calls (the test pins 1 107): 0 transactions, 0 lock waiters, 0.6 ms median; counted exactly it
 * is 1.1 to 1.3 transactions a call, 3 waiters and 210 to 255 ms median). If WRITES turns ENFORCING the same rows are counted exactly, call by
 * call, and take the slower figure: that is for whoever decides the switch (#9868 leaves it).
 * The switch site is `count` in `modules/auth/lib/rateLimit/memoryCounts.ts` (a class this process last read as LOG_ONLY is added in
 * memory; any other is exact), called from `admitOperationRate`; `rateClassCharge9868.test.ts` pins the win (no transaction, no statement)
 * and the ENFORCING figure (exact). A process that has not read the policy yet (a cold start) counts exactly too. With the policy store
 * unreadable the exact path is tried, nothing is recorded and the call is served: the count-only row of a busy class never refuses
 * (#9614 acceptance 6; the fail-open case of the test pins both).
 * If a row that refuses is ever added to WRITES, the timer calls would not share its budget: a count-only call is counted in the bucket class
 * `WRITES:count` (`admitRateInTx`, #9611), which no refusing call reads. Sharing it would take a change there, and a decision.
 *
 * MCP names are without `amalit_` in the data below. A tool that calls a field's resolver reaches the raw resolver map, which the
 * GraphQL endpoint's wrapper does not see, so a tool is charged by its own `MCP` row, once.
 */
import type { FieldClass } from '../modules/auth/lib/rateLimit/config.js';

/**
 * The nine WRITES calls a host's poller makes on a timer (#9868): the one list the table, `rateClassCharge9614.test.ts` and
 * `rateClassCharge9868.test.ts` read, so a tenth timer-called mutation is added here once and every place sees it.
 */
export const TIMER_CALLED = [
  'acknowledgeDeliveryBatches', 'acknowledgeWakes', 'collectHostOperations', 'recordHostSweepRun', 'registerHost',
  'reportHostOperation', 'reportHostSessionModel', 'setHostWorkerAvailability', 'setHostWorkerTerminals',
] as const;

export type RateStatus = 'charged' | 'own-check' | 'elsewhere' | 'not-charged-yet';
export type RateWhere = 'Query' | 'Mutation' | 'MCP';
/** `countOnly`: the row is counted as in LOG_ONLY and never refuses over a limit, whatever its class's mode on a server (#9611). */
export interface RateRow { readonly status: RateStatus; readonly fieldClass: FieldClass | null; readonly countOnly?: boolean }

export type Block = readonly [RateStatus, FieldClass | null, RateWhere, readonly string[]];

const BLOCKS: readonly Block[] = [
  ['charged', 'CREDENTIALS', 'Mutation', [
    'acceptInvitation', 'approveMergeUsersConsent', 'createAgentWebhook', 'createAppKey', 'createUserApiKey',
    'regenerateAppKey', 'requestSignInRemoval', 'rotateAgentWebhook', 'startConnection', 'startImpersonation',
  ]],
  ['charged', 'OUTBOUND', 'Mutation', [
    'calendarCreateEvent', 'calendarDeleteEvent', 'calendarRespondToEvent', 'calendarUpdateEvent', 'createSlackConnection',
    'createTelegramConnection', 'createUserInvitation', 'emailSendDraft', 'exchangeReply', 'exportNodeToGoogleDoc', 'importNode',
    'inviteUser', 'pushMemoryToGit', 'testAiServiceConfig', 'testExchangeConnection',
  ]],
  ['own-check', 'CREDENTIALS', 'Mutation', [
    'beginMergeUsersConsent', 'issueAccountLink', 'issueSecretReadClient', 'requestRehome', 'revealSecret',
  ]],
  ['own-check', 'FAN_OUT_READS', 'MCP', [
    'find_nodes', 'find_objects', 'match_paths',
  ]],
  ['own-check', 'FAN_OUT_READS', 'Query', [
    'attachableMemories', 'effectiveAccesses', 'findNodes', 'findObjects', 'matchPaths', 'memoryLocSegments',
  ]],
  ['own-check', null, 'Mutation', [
    'judgeChatReply', 'recordPiiAccess', 'runChatTurn',
  ]],
  ['own-check', 'OTHER_READS', 'MCP', [
    'get_secret', 'list_secrets',
  ]],
  ['own-check', 'OTHER_READS', 'Query', [
    'appPiiAccessList', 'appSecurityReviewers', 'deletedAppsWithPiiAccessRecord', 'mySecretReadClients',
    'mySecretReadClientsPage', 'piiAccessRecords', 'secret', 'secretEvents', 'secrets',
  ]],
  ['own-check', 'WRITES', 'Mutation', [
    'createAgentTask', 'createAgentTasks', 'createSecret', 'deleteSecret', 'recordAppAction', 'setAppPiiAccessList',
    'setAppSecurityReviewers', 'setSecretProtected', 'updateSecret', 'withdrawSecretChangeRequest',
  ]],
  // #8935, #10020, #10055: `elsewhere` for the two suspend mutations below means limited upstream, not charged in another class: the registry
  // limits them (the caller is also a platform admin on a fresh sign-in). It says nothing of `joinWaitingList` and `sendContactMessage`,
  // which sit in the same row and which the registry does not limit. `suspendIdentity` has the registry's 60 suspends an hour per server
  // (LIMIT_SUSPEND_PER_HOUR); `unsuspendIdentity` does NOT share that budget: it has only the registry's general signed limit
  // (LIMIT_SIGNED_PER_MINUTE, 600 a minute per server). amalit-registry `src/config.ts` and `src/api/identities.ts` at fe58a87b24.
  ['elsewhere', null, 'Mutation', [
    'joinWaitingList', 'sendContactMessage', 'suspendIdentity', 'unsuspendIdentity',
  ]],
  ['elsewhere', null, 'Query', [
    'invitation',
  ]],
  ['charged', 'SESSION_CREDENTIALS', 'Mutation', [
    'redeemLaunchGrant', 'redeemRelaunchGrant', 'reissueSessionCredential', 'resumeSession',
  ]],
  ['charged', 'FAN_OUT_READS', 'MCP', [
    'agent_boot_prompt', 'agent_tasks', 'get_instructions', 'get_next_node', 'get_nodes', 'list_nodes',
    'list_recovery_edges', 'list_recovery_nodes', 'run_action', 'scope_explain', 'search', 'sync_graph', 'validate',
    'web_poll_list',
  ]],
  ['charged', 'FAN_OUT_READS', 'Mutation', [
    'planNodeMove', 'syncMemory',
  ]],
  ['charged', 'FAN_OUT_READS', 'Query', [
    'accountUsageAccounts', 'accountUsageProjection', 'accountUseByWorker', 'actionRegisterIndex',
    'agentInstructions', 'agentServedBootPrompt', 'agentTaskList', 'agentTaskListPage', 'agentTaskTree',
    'agentTaskTreePage', 'aiSpend', 'appNodes', 'appNodesPage', 'calendarEvent', 'calendarEvents', 'calendarSchedule',
    'calendars', 'calendarsPage', 'channelMessageSearch', 'compiledPromptPartChanges', 'dashboardWidgetData',
    'dashboardWidgetDataPage', 'deleteWorkerPreview', 'driveFile', 'driveFileExport', 'driveFiles', 'edges',
    'effectiveAccess', 'exchangeFolders', 'exchangeFoldersPage', 'exchangeMessages', 'globalSearch', 'mcpServerTools',
    'mcpServerToolsPage', 'memoryEdges', 'memoryNodes', 'memoryUsageSummary', 'memoryUsageSummaryPage', 'nodeBatch',
    'nodeExport', 'orgBootPromptSigningPreview', 'organizationRenamePreview', 'previewAgentTaskMatch', 'pullRequestReadiness', 'recoveryEdges',
    'recoveryNodes', 'registerRoleCandidates', 'registerRolePick', 'renderRunNode', 'reviewQualityReport',
    'scopeExplain', 'selectedSkillFilePlan', 'sessionBootPrompt', 'skillPlan', 'specBacklinksPage', 'specDocument',
    'specUnresolvedReferencesPage', 'teamAvailability', 'teamChatSearch', 'teamComposition', 'teamHealth',
    'teamMetrics', 'teamRoster', 'teamUtilization', 'teamWorkerLoad', 'usageActivity', 'validateMemory',
    'verifyMemoryNodes', 'webPolls', 'webPollsPage', 'workerHistoryCounts',
  ]],
  ['charged', 'OTHER_READS', 'MCP', [
    'agent_processes', 'agent_task_lint', 'agent_ticker_subscription_list', 'check_node_schema',
    'get_automation_team_snapshot_grant', 'get_comment', 'get_node', 'get_object', 'get_question',
    'get_recovery_node', 'get_run', 'get_signing_request', 'list_apps', 'list_automation_team_snapshot_grants',
    'list_comments', 'list_memories', 'list_question_logs', 'list_questions', 'list_scopes', 'preview_automation',
    'server_info', 'set_active_app', 'set_active_memory', 'set_active_org', 'set_active_scope', 'whoami',
  ]],
  // #9615: called on a timer by the host commands. Held until the cost of counting them is measured.
  ['not-charged-yet', 'OTHER_READS', 'Query', [
    'agentTasksPage', 'deliveryBatches', 'dueWakes', 'hostDesiredState', 'hostOperations', 'hostRegistrations', 'hostSetup',
    'myApp',
    'session', 'teamChatMessages',
  ]],
  ['charged', 'OTHER_READS', 'Query', [
    'accountDeletionScope', 'accountLinkOptions', 'accountLogins', 'homeServerState', 'action', 'actionTickets', 'agent', 'agentAssets', 'agentModelGroups', 'agentModelGroupsPage',
    'agentProcessList', 'agentProcessListPage', 'agentRevisions', 'agentSchedules', 'agentSubscriptions',
    'agentSubscriptionsPage', 'agentTask', 'agentTaskExternalIdChanges', 'agentTaskLint', 'agentTaskStallSchedule',
    'agentTasks', 'agentTeamEvents', 'agentTeamEventsPage', 'agentTeamHost', 'agentTeamHosts', 'agentTeamHostsPage',
    'agentTickerSubscriptions', 'agentTickerSubscriptionsPage', 'agentTickerTemplates', 'agentWebhooks', 'agents',
    'aiModelPrice', 'aiModelPrices', 'aiProviderEndpoints', 'aiServiceConfig', 'aiServiceConfigs', 'app',
    'appDeliverySettings', 'appQuestionDeciders', 'appGrants', 'appKeyScopeCatalogue', 'appKeys', 'appKeysPage',
    'appMemoryScope', 'appRoleLists', 'appRun', 'appRuns', 'appTickerSettings', 'appWorkerGrants', 'apps',
    'assetDownloadUrl', 'assets', 'attendeeRegister', 'attendeeRegisterPage', 'authContext', 'authenticationStatus',
    'automationApproval', 'automationApprovals', 'automationTeamSnapshotGrant', 'automationTeamSnapshotGrants',
    'castWorkerPreview', 'channel', 'channelMessages', 'channelReadState', 'channels', 'chatAiConfigChoices',
    'chatAiConfigChoicesPage', 'chatEffectiveToolChoice', 'chatHistory', 'chatHistoryPage', 'chatServedPrompts',
    'chatToolChoiceFor', 'chatTurnLimitMaximums', 'checkNodeSchema', 'comment', 'commentThreads',
    'compiledPromptProvenance', 'connectionFlow', 'connectionGrant', 'connectionGrants', 'contextReset',
    'creditBalance', 'creditLedgerEntries', 'dashboardWidgetPresets', 'dashboardWidgetPresetsPage',
    'dashboardWidgets', 'dashboardWidgetsPage', 'edge', 'effectiveActionPolicy', 'effectiveModelGroups',
    'effectiveModelGroupsPage', 'exchangeConnections', 'exchangeConnectionsPage', 'externalTasksReport', 'grant',
    'grantActions', 'grantSigningRequest', 'grantSigningSelection', 'grants', 'heldWorkers', 'homeAssistantInstance',
    'homeAssistantInstanceOps', 'homeAssistantInstances', 'hostRegistrationsPage', 'hostSweepRuns',
    'hostSweepRunsPage', 'hostWorkerView', 'impersonationSession', 'impersonationSessions', 'installMemory',
    'latestAppRun', 'marketplaceAgents', 'marketplaceMemories', 'marketplaceOrganizations', 'mcpServer', 'mcpServers',
    'me', 'memories', 'memory', 'memoryAssets', 'memoryConfig', 'memoryConfigTemplate', 'memoryConfigTemplates',
    'memoryMembers', 'mergeUsersPreview', 'myAgentSubscriptions', 'myAgentSubscriptionsPage', 'myChannelMembership',
    'myChannels', 'myChats', 'myChatsPage', 'myGrants', 'myHostLaunchConsents', 'myHostLaunchConsentsPage',
    'myPasskeys', 'myPasskeysPage', 'mySignInRemovals', 'mySignIns', 'myUserApiKeys', 'myUserApiKeysPage', 'nextNode', 'node',
    'nodeAuthoringCheck', 'nodeEdgeRemovals', 'nodeEdgeRemovalsPage', 'nodeRevision', 'nodeRevisions',
    'nodeRevisionsPage', 'nodeUsage', 'object', 'orgBootPromptSigning', 'organization', 'organizations',
    'ownerLimits', 'previewAgentSchedule', 'previewAutomation', 'principalGrant', 'principalGrants', 'publicAgents',
    'publicOrganization', 'question', 'questionLog', 'questionLogs', 'questionLogsPage', 'questions', 'quotaCounters',
    'rateLimitPolicies', 'recoveryNode', 'registerEntries', 'registerEntry', 'resendSender', 'resendSenders',
    'resolveAIConfig', 'resolveAiServiceConfigs', 'resolveAiServiceConfigsPage', 'resolveUrn',
    'saturationAlarmWakeRoles', 'scope', 'scopes', 'secretChangeRequest', 'secretChangeRequests',
    'secretChangeRequestsPage', 'serverInfo', 'sessions', 'sessionsPage', 'signingRequest', 'slackConnection',
    'slackConnections', 'teamRoles', 'teamSpecSchema', 'teamStopSignals', 'teamWorkItems', 'telegramConnection',
    'telegramConnections', 'ticker', 'tickers', 'tickersPage', 'usageEvents', 'usageEventsPage', 'user',
    'userAccessEndRecords', 'users', 'verifyNode', 'verifyQuestion', 'worker', 'workerWakeSettings', 'workers',
  ]],
  ['charged', 'WRITES', 'MCP', [
    'agent_set_base', 'agent_set_index_refs', 'agent_ticker_subscription_add', 'agent_ticker_subscription_remove',
    'amend_question', 'answer_question', 'ask_question', 'create_app_memory', 'create_comment', 'create_edge',
    'create_grant', 'create_memory', 'create_node', 'create_object', 'create_parent_node', 'create_review',
    'create_scope', 'create_task', 'delete_comment', 'delete_edge', 'delete_node', 'delete_object', 'delete_scope',
    'edit_comment', 'end_session', 'lock_memory', 'move_node', 're_adopt_automation', 'record_content_validation',
    'record_grant_use', 'reopen_comment_thread', 'replace_text', 'reply_to_comment', 'request_signature',
    'resolve_comment_thread', 'restore_node', 'retire_spec', 'retract_question_answer',
    'revoke_automation_team_snapshot_grant', 'run_task', 'set_asset_public_link', 'set_automation_team_snapshot_grant',
    'start_session', 'unlock_memory', 'update_edge', 'update_node', 'update_node_data', 'update_nodes', 'update_object',
    'update_review', 'update_scope', 'update_task', 'web_poll_cancel', 'withdraw_question', 'withdraw_signing_request',
  ]],
  ['charged', 'WRITES', 'Mutation', TIMER_CALLED],
  ['charged', 'WRITES', 'Mutation', [
    'acknowledgeAlarm', 'acquireEditorLock', 'addAgentTaskBlocker', 'addAgentTickerSubscription', 'addAgentToApp',
    'addAgentToAppWithGrantReport', 'addChannelMember', 'addMemoryMember', 'addMemoryToAgent', 'addOrgMember',
    'adjustCredits', 'advanceChannelReadState', 'allocateSpecNode', 'amendQuestion', 'answerQuestion',
    'applyAgentTickerTemplates', 'applyMemoryConfigTemplate', 'applyMemoryConfigTemplateToMemories',
    'approveAutomation', 'approveMemoryNodes', 'approveNode', 'askQuestion', 'assignAgentTask', 'assignHostWorker',
    'assignReviewSeat', 'attachMemoryToApp', 'authorizeContextResetStop', 'beginAssetUploadV2', 'blankGrantUseNote',
    'cancelAgentTask', 'cancelAppRun', 'cancelWebPoll', 'castWorker', 'changeWorkerAgent', 'claimContextReset',
    'clearAgentAIConfig', 'clearAgentTaskWaiting', 'clearAppAIConfig', 'clearNodeHistory', 'clearOwnerLimits',
    'cloneAgent', 'cloneAgentTask', 'cloneAgentWithGrantReport', 'cloneMemory', 'cloneNode', 'compileAgentBootPrompt',
    'compileAppAgentBootPrompt', 'compileWorkerBootPrompt', 'completeAssetUpload', 'correctUsageCosts', 'createAgent',
    'createAgentOrgGrant', 'createAgentOrgGrantWithGrantReport', 'createAgentSchedule', 'createAgentTickerTemplate',
    'createAiServiceConfig', 'createApp', 'createAppMemory', 'createAppUser', 'createAppWithGrantReport',
    'createAssetReferenceNode', 'createChannel', 'createChannelMessage', 'createComment', 'createConnectionGrant',
    'createDashboardWidgetPreset', 'createEdge', 'createGrant', 'createHomeAssistantInstance', 'createMcpServer',
    'createMemory', 'createMemoryConfigTemplate', 'createMemoryInApp', 'createMemoryShare', 'createMemorySubscription',
    'createNode', 'createNodeRoleRule', 'createObject', 'createOrganization', 'createPrincipalGrant',
    'createQuestionLog', 'createRegisterEntry', 'createResendSender', 'createResumeClaim', 'createReviewNode',
    'createRevision', 'createScope', 'createSpecNode', 'createTaskNode', 'createTeamChatMessage', 'createTeamRole',
    'createTicker', 'declineAutomation', 'deleteAgent', 'deleteAgentModelGroup', 'deleteAgentRevision',
    'deleteAgentSchedule', 'deleteAgentTickerTemplate', 'deleteAgentWebhook', 'deleteAiServiceConfig', 'deleteApp',
    'deleteAppModelGroup', 'deleteChannel', 'deleteChat', 'deleteComment', 'deleteCommentThread',
    'deleteDashboardWidgetPreset', 'deleteEdge', 'deleteExchangeConnection', 'deleteHomeAssistantInstance',
    'deleteMcpServer', 'deleteMemory', 'deleteMemoryConfigTemplate', 'deleteMemoryShare', 'deleteMemorySubscription',
    'deleteNode', 'deleteNodeRevision', 'deleteNodeRoleRule', 'deleteObject', 'deleteOrganization',
    'deleteRegisterEntry', 'deleteResendSender', 'deleteScope', 'deleteSlackConnection', 'deleteTeamRole',
    'deleteTelegramConnection', 'deleteTicker', 'deleteUser', 'deleteUserApiKey', 'deleteWorker', 'detachMemoryFromApp',
    'disposeAgentTaskFinding', 'editComment', 'emailCategorizeMessage', 'emailDeleteMessage', 'emailFlagMessage',
    'emailMarkRead', 'emailSaveDraft', 'emailUpdateDraft', 'encryptMemory', 'endAgentSession', 'endAgentlessSession',
    'endSession', 'endUserAccess', 'ensureAppMember', 'exchangeMoveMessage', 'extractParentNodeToMemory',
    'finishAgentTask', 'freezePullRequestHead', 'giveHostLaunchConsent', 'grantApp', 'grantAppKeyScope', 'grantCredits',
    'handBackAgentTask', 'installAgentIntoApp', 'issueHostOperation', 'joinAgentTeamHost', 'joinApp', 'joinChannel',
    'leaveApp', 'leaveChannel', 'liftTeamStopSignal', 'liftUserSuspensionHere', 'linkDefectToPullRequest', 'linkGithubApp', 'linkMemoryToUser',
    'makeAgentTaskReady', 'markOwnTeamChatRead', 'mergeMemories', 'mergeNodes', 'mergeUsers', 'mintActionTickets',
    'moveNode', 'parkAgentTask', 'processChatResponse', 'publishAgentImport', 'publishAgentImportWithGrantReport',
    'publishRevision', 'purgeDeletedAgents', 'purgeUnansweredQuestion', 'reAdoptAutomation', 'reassignAgentTask',
    'recordAgentTaskProgress', 'recordGrantUse', 'recordNodeContentValidationReport', 'recordReadyCall',
    'recordReviewVerdict', 'recordSessionOutcome', 'recordTeamWork', 'recordUsage', 'registerContextResetRecovery',
    'registerSessionCheckpoint', 'reinstallApp', 'reinstallAppWithGrantReport', 'rejectAgentTask',
    'releaseAgentTaskExternalId', 'releaseEditorLock', 'releaseWorker', 'removeAccountLogin', 'removeAgentFromApp',
    'removeAgentImport', 'removeAgentTaskBlocker', 'removeAgentTeamHost', 'removeAgentTickerSubscription',
    'removeAppMember', 'removeChannelMember', 'removeEdge', 'removeMemoryFromAgent', 'removeMemoryMember',
    'removeOrgMember', 'renameQuestionLog', 'renameWorker', 'renumberSpec', 'reopenCommentThread',
    'repairAgentSystemMemory', 'replaceSubtree', 'replyToComment', 'reportAccountLoginExpiry',
    'reportContextResetAgentStopped', 'reportContextResetCleared', 'reportContextResetRelaunchFailed',
    'reportContextResetRelaunched', 'reportExternalTasks', 'requestGrantSelectionSignature', 'requestGrantSignature',
    'requestNodeSignature', 'reserveSpecCitation', 'resolveCommentThread', 'restartWorkerSession', 'restoreAsset',
    'restoreNode', 'restoreNodeRevision', 'restoreRevision', 'retireSpec', 'retireWorker', 'retractQuestionAnswer',
    'retryFailedEmbeddings', 'revokeAgentOrgGrant', 'revokeAgentSubscription', 'revokeAppGrant', 'revokeAppKey',
    'revokeAppKeyScope', 'revokeAutomationTeamSnapshotGrant', 'revokeConnectionGrant', 'revokeGrant',
    'revokePrincipalGrant', 'revokeUserApiKey', 'runTask', 'saveChatSummary', 'searchReplaceInNodes',
    'searchReplaceInSpecNodes', 'sendChatMessage', 'setAccountOwner', 'setAgentAssetUploadEnabled', 'setAgentBase',
    'setAgentBootPrompt', 'setAgentIndexRefs', 'setAgentModelGroup', 'setAgentTaskPriority',
    'setAgentTaskStallSchedule', 'setAgentTaskWaiting', 'setAgentTaskWeight', 'setAiModelPrice',
    'setAppAgentBootPrompt', 'setAppChatbotAiConfig', 'setAppDeliverySettings', 'setAppMainAgent', 'setAppModelGroup',
    'setAppProperties', 'setAppQuestionDeciders', 'setAppRoleList', 'setAppSweepMode', 'setAppTickerSettings',
    'setAssetPublicLink', 'setAutomationTeamSnapshotGrant', 'setDashboardWidgets', 'setHostResetContext',
    'setHostSetupSource', 'setMemoryAuthoredRemoteImages', 'setMemorySourceToken', 'setModelFamilyAvailability',
    'setOrgBootPromptSigning', 'setOwnerLimits', 'setQuestionLogDeciders', 'setQuotaLimit', 'setRateLimitPolicy',
    'setReviewSchedule', 'setSaturationAlarmWakeRoles', 'setTeamPause', 'setTeamStopSignal', 'setUserApiKeyHidden',
    'setWorkerAvailability', 'setWorkerBootPrompt', 'setWorkerLeaveAlone', 'setWorkerLifecycle',
    'setWorkerOpenTaskLimit', 'setWorkerReportsTo', 'setWorkerWakeSettings', 'softDeleteAsset', 'startAgentSession',
    'startAgentTask', 'startChat', 'startSession', 'stopImpersonation', 'stopSignInRemoval', 'subscribeWorker', 'suspendUserHere', 'takeSessionCheckpoint',
    'transferMemoryOwnership', 'triggerAppRun', 'unassignHostWorker', 'uninstallAgentFromApp', 'uninstallApp',
    'unlinkGithubApp', 'unlockNodeRoleRule', 'unsubscribeWorker', 'updateAgent', 'updateAgentMemoryRole',
    'updateAgentSchedule', 'updateAgentTask', 'updateAgentTeamHost', 'updateAgentTickerTemplate',
    'updateAiServiceConfig', 'updateApp', 'updateChannel', 'updateChannelMember', 'updateChatTitle',
    'updateDashboardWidgetPreset', 'updateEdge', 'updateHomeAssistantInstance', 'updateMcpServer', 'updateMemory',
    'updateMemoryConfigTemplate', 'updateMemoryMemberRole', 'updateMemoryShareRole', 'updateMemorySubscription',
    'updateMyPolicy', 'updateMyProfile', 'updateNode', 'updateNodeData', 'updateNodeProperties', 'updateNodeRevision',
    'updateNodeRoleRule', 'updateNodes', 'updateObject', 'updateOrgGithubApp', 'updateOrgMember', 'updateOrganization',
    'updateRegisterEntry', 'updateResendSender', 'updateReviewNode', 'updateScope', 'updateSession', 'updateSpecNode',
    'updateTaskNode', 'updateTeamCollections', 'updateTeamRole', 'updateTicker', 'updateUserRoles', 'updateWorker',
    'withdrawGrant', 'withdrawGrantSigningRequest', 'withdrawGrantSigningSelection', 'withdrawHostLaunchConsent',
    'withdrawQuestion', 'withdrawReviewVerdict', 'withdrawSigningRequest',
  ]],
];

/** The table key of a root field (`Query.x`, `Mutation.x`) or a tool (`MCP.amalit_x`). */
export const rateKey = (where: RateWhere, name: string): string => (where === 'MCP' ? `MCP.${name}` : `${where}.${name}`);

/**
 * Builds a table from blocks. Refuses a name given twice, and a `charged` block with no class (an entrance could not say what
 * it charges: #9673). Every `charged` row is count-only (#9611's amendment); `countOnly` describes a `charged` row only, so an `own-check` row (charged by a check of its own, not by an entrance) carries none.
 */
export function buildRateClassTable(blocks: readonly Block[]): ReadonlyMap<string, RateRow> {
  const table = new Map<string, RateRow>();
  for (const [status, fieldClass, where, names] of blocks) {
    if (status === 'charged' && fieldClass === null) throw new Error(`rate class table: a charged ${where} block has no class`);
    for (const name of names) {
      const key = rateKey(where, where === 'MCP' ? `amalit_${name}` : name);
      if (table.has(key)) throw new Error(`rate class table: ${key} is named twice`);
      table.set(key, Object.freeze(status === 'charged' ? { status, fieldClass, countOnly: true } : { status, fieldClass }));
    }
  }
  return table;
}

/** The table, built once. */
export const RATE_CLASS_TABLE: ReadonlyMap<string, RateRow> = buildRateClassTable(BLOCKS);

/**
 * #9673: why each row that could read as another class has the class it has, one line each. A test holds every key
 * to a row of the table, so a rename or a move cannot leave a line behind.
 */
export const BORDERLINE_RATIONALE: Readonly<Record<string, string>> = {
  'Mutation.mintActionTickets': 'WRITES: adds comm.outbound or secret.use tickets to an org ledger (an allowance an org admin sets); no one presents a ticket as a credential.',
  'Mutation.createResumeClaim': 'WRITES: a 60-second claim on the caller\'s own session, redeemed only by the caller\'s own token; the redemption (resumeSession) is the CREDENTIALS row.',
  'Mutation.setMemorySourceToken': 'WRITES: stores a Git token the caller already holds, encrypted, for a mirror; it issues no credential.',
  'Mutation.registerHost': 'WRITES: a host key refreshes its own registration; it authenticates with a key it has and mints none.',
  'Mutation.issueHostOperation': 'WRITES: queues an operation for a host; a launch or relaunch grant is minted later, when the host collects it (collectHostOperations), and redeemed by the CREDENTIALS rows redeemLaunchGrant and redeemRelaunchGrant.',
  'Query.assetDownloadUrl': 'OTHER_READS: a presigned link (at most an hour) to one asset the caller can already read; it gives no access the caller lacks.',
};
