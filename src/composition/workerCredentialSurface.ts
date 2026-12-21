/**
 * #1880 (S3): what a worker session's credential may call. ONE closed table for both surfaces, deny by default: a GraphQL
 * root field or an MCP tool that is not here is refused before anything runs, so a new door is closed to such a caller
 * until someone adds it. It is a gate in front of the doors, never instead of them: a listed door's own checks (the
 * actor, the reach, the person-only gate, the instruction claim) run as they always did.
 *
 * What is left out on purpose, and stays out: a person's own acts (minting a token, a memory's visibility, owner or
 * sharing, organization membership and roles, giving a grant, a passkey, answering a question put to a person), starting,
 * resuming or claiming another session, the settings of the platform, an organization or a connection, and every act of a
 * host key. A person uses their own credential for those.
 *
 * `own` names the argument that carries a session: it must be the credential's own. `required` is for a door that acts as
 * the PERSON when that argument is missing. `refuse` names arguments that would make a listed door do something left out.
 */
import { getArgumentValues, getVariableValues, GraphQLError, type FieldNode, type GraphQLObjectType, type OperationDefinitionNode, type SelectionSetNode } from 'graphql';
import type { ApolloServerPlugin } from '@apollo/server';
import type { AuthContext } from '../modules/auth/middleware/auth.js';
import { AUTHORIZATION_DENIED_CODE } from '../modules/auth/lib/auth/authorizationDenied.js';
import { fragmentMap, topLevelFieldNames } from '../modules/auth/api/graphql/impersonationReadOnlyPlugin.js';
import { otherSessionRefusal, WORKER_CREDENTIAL_OTHER_SESSION } from '../modules/platform/lib/requestSessionBinding.js';

type Rule = { own?: string; required?: true; refuse?: readonly string[] };
type Surface = Readonly<Record<string, Rule>>;

const listed = (names: string): Surface => Object.fromEntries(names.trim().split(/\s+/).map((name) => [name, {}]));

export const WORKER_CREDENTIAL_SURFACE = {
  query: {
    ...listed(`
      __typename __schema __type authContext authenticationStatus serverInfo me
      resolveUrn effectiveAccess node findNodes object findObjects globalSearch edge edges nodeBatch nodeAuthoringCheck nodeExport
      nodeUsage nodeRevisions nodeRevisionsPage nodeRevision nodeEdgeRemovals verifyNode verifyMemoryNodes nextNode renderRunNode
      validateMemory checkNodeSchema specBacklinksPage specDocument specUnresolvedReferencesPage teamSpecSchema
      memory memories installMemory memoryNodes memoryEdges memoryLocSegments matchPaths memoryConfig memoryUsageSummary usageActivity
      recoveryNode recoveryNodes recoveryEdges commentThreads comment
      question questions questionLog questionLogs verifyQuestion
      signingRequest grantSigningRequest grantSigningSelection
      app apps myApp appNodes appNodesPage appMemoryScope appKeys appKeysPage appKeyScopeCatalogue
      agent agents agentTaskList agentTaskLint agentInstructions agentProcessList agentServedBootPrompt agentRevisions skillPlan selectedSkillFilePlan
      scope scopes scopeExplain channel channels channelMessages channelMessageSearch channelReadState teamChatMessages teamChatSearch
      registerEntry registerEntries attendeeRegister registerRoleCandidates registerRolePick actionRegisterIndex
      agentTask agentTasks agentTasksPage agentTaskTree previewAgentTaskMatch agentTeamEvents agentTeamEventsPage agentTaskExternalIdChanges
      agentTaskStallSchedule saturationAlarmWakeRoles externalTasksReport appRoleLists pullRequestReadiness reviewQualityReport
      teamHealth teamAvailability teamRoster teamWorkerLoad teamMetrics teamUtilization teamComposition teamStopSignals accountUsageProjection
      teamWorkItems worker workers heldWorkers teamRoles castWorkerPreview deleteWorkerPreview workerHistoryCounts
      agentTickerTemplates agentTickerSubscriptions agentModelGroups effectiveModelGroups tickers tickersPage ticker appTickerSettings
      appDeliverySettings workerWakeSettings dueWakes deliveryBatches agentTeamHosts agentTeamHost contextReset
      session sessions sessionsPage
      agentAssets memoryAssets assets assetDownloadUrl
      appRun latestAppRun appRuns previewAutomation automationTeamSnapshotGrants automationTeamSnapshotGrant
      grant grants appGrants appWorkerGrants grantActions action secret secrets
    `),
    sessionBootPrompt: { own: 'sessionId' },
  },
  mutation: {
    ...listed(`
      __typename
      setReviewSchedule freezePullRequestHead assignReviewSeat recordReviewVerdict withdrawReviewVerdict recordReadyCall linkDefectToPullRequest
      createAgentTask createAgentTasks setAgentTaskPriority addAgentTaskBlocker removeAgentTaskBlocker updateAgentTask assignAgentTask
      reassignAgentTask startAgentTask recordAgentTaskProgress setAgentTaskWaiting clearAgentTaskWaiting disposeAgentTaskFinding finishAgentTask
      cancelAgentTask releaseAgentTaskExternalId handBackAgentTask rejectAgentTask parkAgentTask cloneAgentTask makeAgentTaskReady
      acknowledgeAlarm setAgentTaskStallSchedule setSaturationAlarmWakeRoles reportExternalTasks setAppRoleList recordAppAction
      createTicker updateTicker deleteTicker subscribeWorker unsubscribeWorker applyAgentTickerTemplates setAppTickerSettings setAppDeliverySettings
      setWorkerWakeSettings acknowledgeWakes acknowledgeDeliveryBatches setTeamPause setAppSweepMode setWorkerLeaveAlone setAppProperties
      setTeamStopSignal liftTeamStopSignal setWorkerAvailability setModelFamilyAvailability setAppModelGroup deleteAppModelGroup
      assignHostWorker unassignHostWorker updateAgentTeamHost setHostSetupSource issueHostOperation
      castWorker retireWorker updateWorker renameWorker changeWorkerAgent deleteWorker setWorkerReportsTo
      ensureAppMember removeAppMember leaveApp revokeAppKey revokeAppKeyScope revokeGrant revokeAppGrant
      revokeAutomationTeamSnapshotGrant recordGrantUse setAssetPublicLink
      createNode createSpecNode reserveSpecCitation allocateSpecNode retireSpec renumberSpec updateSpecNode createReviewNode updateReviewNode
      createTaskNode updateTaskNode updateNode updateNodes updateNodeData updateNodeProperties createObject updateObject deleteObject
      searchReplaceInNodes searchReplaceInSpecNodes deleteNode restoreNode restoreNodeRevision moveNode planNodeMove cloneNode mergeNodes
      replaceSubtree createEdge updateEdge deleteEdge removeEdge importNode runTask recordNodeContentValidationReport
      requestNodeSignature withdrawSigningRequest
      createComment replyToComment editComment deleteComment resolveCommentThread reopenCommentThread
      askQuestion amendQuestion withdrawQuestion
      createRegisterEntry updateRegisterEntry
      beginAssetUploadV2 completeAssetUpload createAssetReferenceNode
    `),
    updateSession: { own: 'id' },
    // A resume claim lets whoever holds it take the session over: a person's act.
    endSession: { own: 'id', refuse: ['resumeClaim'] },
    recordSessionOutcome: { own: 'sessionId' },
    registerSessionCheckpoint: { own: 'sessionId' },
    takeSessionCheckpoint: { own: 'sessionId' },
    registerContextResetRecovery: { own: 'input.sessionId' },
    recordUsage: { own: 'event.sessionId' },
    // Without its session each of these four acts as the person.
    createTeamChatMessage: { own: 'sessionRef', required: true },
    createChannelMessage: { own: 'sessionRef', required: true },
    markOwnTeamChatRead: { own: 'sessionRef', required: true },
    recordTeamWork: { own: 'sessionRef', required: true },
  },
  tool: {
    ...listed(`
      hadron_whoami hadron_server_info hadron_get_instructions hadron_agent_boot_prompt hadron_agent_processes hadron_agent_tasks hadron_agent_task_lint
      hadron_find_nodes hadron_get_node hadron_get_nodes hadron_get_next_node hadron_list_nodes hadron_search hadron_match_paths
      hadron_get_object hadron_find_objects hadron_list_memories hadron_list_apps hadron_list_scopes hadron_scope_explain hadron_validate hadron_check_node_schema
      hadron_list_recovery_nodes hadron_list_recovery_edges hadron_get_recovery_node hadron_get_run hadron_list_secrets hadron_get_secret
      hadron_create_node hadron_create_parent_node hadron_create_object hadron_create_review hadron_create_task hadron_update_node hadron_update_nodes
      hadron_update_node_data hadron_update_object hadron_update_review hadron_update_task hadron_replace_text hadron_move_node hadron_delete_node
      hadron_delete_object hadron_restore_node hadron_retire_spec hadron_create_edge hadron_update_edge hadron_delete_edge
      hadron_record_content_validation hadron_request_signature hadron_withdraw_signing_request hadron_get_signing_request hadron_run_task
      hadron_list_comments hadron_get_comment hadron_create_comment hadron_reply_to_comment hadron_edit_comment hadron_delete_comment
      hadron_resolve_comment_thread hadron_reopen_comment_thread
      hadron_ask_question hadron_amend_question hadron_withdraw_question hadron_get_question hadron_list_questions hadron_list_question_logs
      hadron_list_channels hadron_channel_read hadron_channel_post hadron_team_chat_read hadron_team_chat_search hadron_team_chat_post
      hadron_team_chat_mark_read hadron_team_chat_inbox hadron_team_chat_inbox_ack
      hadron_list_workers hadron_get_worker hadron_cast_worker hadron_update_worker hadron_change_worker_agent hadron_delete_worker
      hadron_set_worker_reports_to hadron_team_work_items hadron_record_work
      hadron_task_get hadron_task_list hadron_task_create hadron_task_update hadron_task_assign hadron_task_reassign hadron_task_start
      hadron_task_progress hadron_task_finish hadron_task_cancel hadron_task_park hadron_task_make_ready hadron_alarm_ack hadron_team_events
      hadron_team_roster hadron_team_availability hadron_worker_availability_set hadron_model_family_availability_set hadron_set_team_pause
      hadron_stall_schedule_get hadron_stall_schedule_set hadron_saturation_wake_roles hadron_saturation_wake_roles_set
      hadron_external_tasks_report hadron_external_tasks_report_set hadron_role_lists hadron_role_list_set
      hadron_stop_signal_list hadron_stop_signal_set hadron_stop_signal_lift
      hadron_ticker_list hadron_ticker_create hadron_ticker_update hadron_ticker_delete hadron_ticker_subscribe hadron_ticker_unsubscribe
      hadron_agent_ticker_template_list hadron_agent_ticker_subscription_list hadron_worker_wake_settings hadron_due_wakes hadron_ack_wakes
      hadron_delivery_settings_get hadron_delivery_settings_set
      hadron_register_list hadron_register_add hadron_record_grant_use hadron_set_asset_public_link
      hadron_preview_automation hadron_get_automation_team_snapshot_grant hadron_list_automation_team_snapshot_grants
      hadron_revoke_automation_team_snapshot_grant
    `),
    hadron_end_session: { own: 'id' },
  },
} satisfies { query: Surface; mutation: Surface; tool: Surface };

type Caller = Pick<AuthContext, 'workerCredential'>;
type Verdict = null | { kind: 'not-listed' } | { kind: 'other-session' } | { kind: 'argument'; argument: string };

const ruleOf = (surface: Surface, name: string): Rule | undefined => (Object.hasOwn(surface, name) ? surface[name] : undefined);

const at = (args: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | null | undefined)?.[key], args);

/** One call judged against its rule. An absent session is the credential's own, except where leaving it out means the person. */
function judge(rule: Rule | undefined, args: unknown, ownSessionId: string, sessionArgument = rule?.own): Verdict {
  if (!rule) return { kind: 'not-listed' };
  for (const argument of rule.refuse ?? []) {
    const value = at(args, argument);
    if (value !== undefined && value !== null && value !== false) return { kind: 'argument', argument };
  }
  if (!sessionArgument) return null;
  const named = at(args, sessionArgument);
  if (named === undefined || named === null || named === '') return rule.required ? { kind: 'argument', argument: sessionArgument } : null;
  return typeof named === 'string' && named.trim() === ownSessionId ? null : { kind: 'other-session' };
}

/** What a refusal says. It names the door and the argument the caller sent, and nothing about any session or row. */
function refusalText(verdict: Exclude<Verdict, null>, door: string): string {
  if (verdict.kind === 'other-session') return otherSessionRefusal().message;
  if (verdict.kind === 'argument') return `A worker session's credential may not call ${door} this way: check its argument ${verdict.argument}.`;
  return `A worker session's credential may not call ${door}. A person does this with their own credential.`;
}

/** The root fields of an operation as nodes, fragments expanded. {@link topLevelFieldNames} has proven it can be walked. */
function rootFields(selectionSet: SelectionSetNode, fragments: ReturnType<typeof fragmentMap>): FieldNode[] {
  return selectionSet.selections.flatMap((selection) =>
    selection.kind === 'Field' ? [selection]
      : rootFields(selection.kind === 'InlineFragment' ? selection.selectionSet : fragments.get(selection.name.value)!.selectionSet, fragments));
}

const denied = (message: string, extensions: Record<string, unknown> = {}) =>
  new GraphQLError(message, { extensions: { code: AUTHORIZATION_DENIED_CODE, reason: 'WORKER_CREDENTIAL_SURFACE', ...extensions, http: { status: 200 } } });

/** The GraphQL half: the whole operation is refused, before any resolver, when one of its root fields is. */
export const workerCredentialSurfacePlugin: ApolloServerPlugin<Caller> = {
  async requestDidStart() {
    return {
      async didResolveOperation({ operation, document, contextValue, schema, request }) {
        const own = contextValue.workerCredential?.sessionId;
        if (!own) return;
        const op = operation as OperationDefinitionNode;
        const fragments = fragmentMap(document);
        // null: the root cannot be enumerated, so it cannot be proven to hold only listed fields.
        if (op.operation === 'subscription' || topLevelFieldNames(op.selectionSet, fragments) === null) throw denied('Forbidden');
        const root = schema.getRootType(op.operation) as GraphQLObjectType;
        const variables = getVariableValues(schema, op.variableDefinitions ?? [], request.variables ?? {});
        for (const field of rootFields(op.selectionSet, fragments)) {
          const name = field.name.value;
          const rule = ruleOf(WORKER_CREDENTIAL_SURFACE[op.operation], name);
          let args: unknown = {};
          // Variables or arguments that do not coerce never reach a resolver: GraphQL answers its own error for them.
          if (rule && (rule.own || rule.refuse)) {
            if (!variables.coerced) return;
            args = getArgumentValues(root.getFields()[name], field, variables.coerced);
          }
          const verdict = judge(rule, args, own);
          if (verdict?.kind === 'other-session') throw otherSessionRefusal();
          if (verdict) throw denied(refusalText(verdict, name), { field: name });
        }
      },
    };
  },
};

/** The tools that write as the PERSON when this argument is true. */
const AS_PERSON_ARGUMENT = 'asMe';

/**
 * The MCP half, asked at the one dispatch boundary for every tool: null to go on, or the refusal to answer. `session` is
 * judged on every tool that is given it, because the server adds that argument to nearly all of them.
 */
export function workerCredentialToolRefusal(auth: Caller, tool: string, args: unknown): { isError: true; content: Array<{ type: 'text'; text: string }> } | null {
  const own = auth.workerCredential?.sessionId;
  if (!own) return null;
  const rule = ruleOf(WORKER_CREDENTIAL_SURFACE.tool, tool);
  const verdict = judge(rule, args, own)
    ?? judge(rule, args, own, 'session')
    ?? (at(args, AS_PERSON_ARGUMENT) === true ? { kind: 'argument' as const, argument: AS_PERSON_ARGUMENT } : null);
  if (!verdict) return null;
  const code = verdict.kind === 'other-session' ? WORKER_CREDENTIAL_OTHER_SESSION.toLowerCase() : 'worker_credential_surface';
  return { isError: true, content: [{ type: 'text', text: `[${code}] ${refusalText(verdict, tool)} Nothing was read or written.` }] };
}
