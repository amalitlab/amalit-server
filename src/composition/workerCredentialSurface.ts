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
import { PERSON_ONLY_ROUTE } from '../modules/platform/lib/personOnlyRoute.js';
import { otherSessionRefusal, WORKER_CREDENTIAL_OTHER_SESSION } from '../modules/platform/lib/requestSessionBinding.js';

/** `required` only beside `own` (#7701, blind P3): it is the own argument's, and a rule without one has nothing to require. */
type Rule = { own: string; required?: true; refuse?: readonly string[] } | { own?: undefined; required?: undefined; refuse?: readonly string[] };
type Surface = Readonly<Record<string, Rule>>;

const listed = (names: string): Surface => Object.fromEntries(names.trim().split(/\s+/).map((name) => [name, {}]));

export const WORKER_CREDENTIAL_SURFACE = {
  query: {
    ...listed(`
      __typename __schema __type authContext authenticationStatus serverInfo me
      resolveUrn effectiveAccess effectiveAccesses node findNodes object findObjects globalSearch edge edges nodeBatch nodeAuthoringCheck nodeExport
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
      reassignAgentTask startAgentTask recordAgentTaskProgress setAgentTaskWeight setAgentTaskWaiting clearAgentTaskWaiting disposeAgentTaskFinding finishAgentTask
      cancelAgentTask releaseAgentTaskExternalId handBackAgentTask rejectAgentTask parkAgentTask cloneAgentTask makeAgentTaskReady
      acknowledgeAlarm setAgentTaskStallSchedule setSaturationAlarmWakeRoles reportExternalTasks setAppRoleList recordAppAction
      createTicker updateTicker deleteTicker subscribeWorker unsubscribeWorker applyAgentTickerTemplates setAppTickerSettings setAppDeliverySettings
      setWorkerWakeSettings acknowledgeWakes acknowledgeDeliveryBatches setTeamPause setAppSweepMode setWorkerLeaveAlone setWorkerLifecycle setWorkerOpenTaskLimit setAppProperties
      setTeamStopSignal liftTeamStopSignal setWorkerAvailability setModelFamilyAvailability setAppModelGroup deleteAppModelGroup
      assignHostWorker unassignHostWorker updateAgentTeamHost setHostResetContext setHostSetupSource issueHostOperation
      castWorker retireWorker updateWorker renameWorker changeWorkerAgent deleteWorker setWorkerReportsTo
      ensureAppMember removeAppMember leaveApp revokeAppKey revokeAppKeyScope revokeGrant revokeAppGrant
      revokeAutomationTeamSnapshotGrant recordGrantUse setAssetPublicLink
      createNode createSpecNode reserveSpecCitation allocateSpecNode retireSpec renumberSpec updateSpecNode createReviewNode updateReviewNode
      createTaskNode updateTaskNode updateNode updateNodes updateNodeData updateNodeProperties createObject updateObject deleteObject
      searchReplaceInNodes searchReplaceInSpecNodes deleteNode restoreNode restoreNodeRevision moveNode planNodeMove cloneNode mergeNodes
      replaceSubtree createEdge updateEdge deleteEdge removeEdge importNode recordNodeContentValidationReport
      requestNodeSignature withdrawSigningRequest
      createComment replyToComment editComment deleteComment resolveCommentThread reopenCommentThread
      askQuestion amendQuestion withdrawQuestion
      createRegisterEntry updateRegisterEntry
      beginAssetUploadV2 completeAssetUpload createAssetReferenceNode
    `),
    // A run as oneself is a run of the person's.
    runTask: { refuse: ['runAsSelf'] },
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
  // The team tools are switched off (#3082, `shared/mcp/disabledTools.ts`), so none is listed. One turned back on needs its
  // own entry here, and `refuse: ['asMe']` if it takes that argument: with it the tool writes as the person.
  tool: {
    ...listed(`
      amalit_whoami amalit_server_info amalit_get_instructions amalit_agent_boot_prompt amalit_agent_processes amalit_agent_tasks amalit_agent_task_lint
      amalit_find_nodes amalit_get_node amalit_get_nodes amalit_get_next_node amalit_list_nodes amalit_search amalit_match_paths
      amalit_get_object amalit_find_objects amalit_list_memories amalit_list_apps amalit_list_scopes amalit_scope_explain amalit_validate amalit_check_node_schema
      amalit_list_recovery_nodes amalit_list_recovery_edges amalit_get_recovery_node amalit_get_run amalit_list_secrets amalit_get_secret
      amalit_create_node amalit_create_parent_node amalit_create_object amalit_create_review amalit_create_task amalit_update_node amalit_update_nodes
      amalit_update_node_data amalit_update_object amalit_update_review amalit_update_task amalit_replace_text amalit_move_node amalit_delete_node
      amalit_delete_object amalit_restore_node amalit_retire_spec amalit_create_edge amalit_update_edge amalit_delete_edge
      amalit_record_content_validation
      amalit_list_comments amalit_get_comment amalit_create_comment amalit_reply_to_comment amalit_edit_comment amalit_delete_comment
      amalit_resolve_comment_thread amalit_reopen_comment_thread
      amalit_ask_question amalit_amend_question amalit_withdraw_question amalit_get_question amalit_list_questions amalit_list_question_logs
      amalit_agent_ticker_subscription_list amalit_set_asset_public_link
      amalit_preview_automation amalit_get_automation_team_snapshot_grant amalit_list_automation_team_snapshot_grants
      amalit_revoke_automation_team_snapshot_grant
    `),
    amalit_run_task: { refuse: ['runAsSelf'] },
    amalit_end_session: { own: 'id', refuse: ['resumeClaim'] },
  },
} satisfies { query: Surface; mutation: Surface; tool: Surface };

type Caller = Pick<AuthContext, 'workerCredential'>;
type Verdict = null | { kind: 'not-listed' } | { kind: 'other-session' } | { kind: 'argument'; argument: string };

const ruleOf = (surface: Surface, name: string): Rule | undefined => (Object.hasOwn(surface, name) ? surface[name] : undefined);

/** A path that crosses a list: its value is not one argument, so it is never read as absent (#7701 item 5, F7). */
const THROUGH_A_LIST = Symbol('through a list');

const at = (args: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((value, key) => {
    if (value === THROUGH_A_LIST || Array.isArray(value)) return THROUGH_A_LIST;
    return (value as Record<string, unknown> | null | undefined)?.[key];
  }, args);

/**
 * The session argument judged: its path, and whether leaving it out means the person. #7701 item 5 (F7): `required` is the
 * rule's own `own` argument's alone, so it is passed with the path and never carried over to MCP's `session`.
 */
type SessionArgument = { path: string; required: boolean };
const ownArgument = (rule: Rule | undefined): SessionArgument | null => (rule?.own ? { path: rule.own, required: rule.required === true } : null);
const MCP_SESSION: SessionArgument = { path: 'session', required: false };

/** One call judged against its rule. An absent session is the credential's own, except where leaving it out means the person. */
export function judge(rule: Rule | undefined, args: unknown, ownSessionId: string, sessionArgument: SessionArgument | null = ownArgument(rule)): Verdict {
  if (!rule) return { kind: 'not-listed' };
  for (const argument of rule.refuse ?? []) {
    const value = at(args, argument);
    // A refused argument reached through a list is refused whatever its items say: it is not proven absent.
    if (value === THROUGH_A_LIST || (value !== undefined && value !== null && value !== false)) return { kind: 'argument', argument };
  }
  if (!sessionArgument) return null;
  const named = at(args, sessionArgument.path);
  // A session named through a list names many: never the credential's own by default (F7, the `own` path through a list).
  if (named === THROUGH_A_LIST) return { kind: 'argument', argument: sessionArgument.path };
  if (named === undefined || named === null || named === '') return sessionArgument.required ? { kind: 'argument', argument: sessionArgument.path } : null;
  return typeof named === 'string' && named.trim() === ownSessionId ? null : { kind: 'other-session' };
}

/** What a refusal says. It names the door and the argument the caller sent, and nothing about any session or row. */
function refusalText(verdict: Exclude<Verdict, null>, door: string): string {
  if (verdict.kind === 'other-session') return otherSessionRefusal().message;
  if (verdict.kind === 'argument') return `A worker session's credential may not call ${door} this way: check its argument ${verdict.argument}.`;
  return `A worker session's credential may not call ${door}. ${PERSON_ONLY_ROUTE}`;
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

/**
 * The MCP half, asked at the one dispatch boundary for every tool: null to go on, or the refusal to answer. `session` is
 * judged on every tool that is given it, because the server adds that argument to nearly all of them.
 */
export function workerCredentialToolRefusal(auth: Caller, tool: string, args: unknown): { isError: true; content: Array<{ type: 'text'; text: string }> } | null {
  const own = auth.workerCredential?.sessionId;
  if (!own) return null;
  const rule = ruleOf(WORKER_CREDENTIAL_SURFACE.tool, tool);
  const verdict = judge(rule, args, own)
    ?? judge(rule, args, own, MCP_SESSION);
  if (!verdict) return null;
  const code = verdict.kind === 'other-session' ? WORKER_CREDENTIAL_OTHER_SESSION.toLowerCase() : 'worker_credential_surface';
  return { isError: true, content: [{ type: 'text', text: `[${code}] ${refusalText(verdict, tool)} Nothing was read or written.` }] };
}
