import { readRenamedEnv } from '../../shared/lib/renamedEnv.js';
import { NO_ACTIVE_APP_HINT } from './appConfigText.js';
import { emitNodeWriteWarnings, renderTaskWarnings, type TaskWarningsContext } from '../../modules/proj/api/graphql/schema/resolvers.taskWarnings.js';
import { registerAutomationTeamSnapshotGrantTools } from '../../modules/proj/mcp/automationTeamSnapshotGrantTools.js';
import { appendDeliveryPending } from '../../modules/team/lib/tickers/deliveryPending.js';
import { mcpAppKeyBindingRefused, mcpContextSessionFields, mcpRequestSessionContext } from '../../modules/auth/mcp/requestSession.js';
import { forgetMemoizedMemoryAccess, withMemoryAccessMemo } from '../../modules/core/lib/auth/memoryAccessMemo.js';
import { isBootPromptRole } from '../../modules/platform/lib/bootPrompt.js';
import { registerAutomationPinTools } from '../../modules/platform/mcp/automationPinTools.js';
import { registerAgentDefinitionTools } from '../../modules/platform/mcp/agentDefinitionTools.js';
// Spec 049 S4 — the protected-loc gate on amalit_update_node (no lock on that path).
import { McpServer } from '@modelcontextprotocol/server';
import { registerLegacyTool, type AmalitMcpServer } from '../../shared/mcp/amalitMcpServer.js';
import { recordedMcpToolCall, recordHostKeyUseApart, refuseHostKeyOnMcp } from '../../modules/team/lib/hostOperations/hostKey.js';
import { collectNodeWriteWarnings } from '../../modules/core/lib/taskUsed.js';
import { mcpDoorCtx, mcpRecoveryCtx, mcpScopeCtx } from '../../modules/core/mcp/callContext.js';
import { scopeErrorResult } from '../../modules/core/mcp/scopeErrorResult.js';
import {
  hasSchemePrefix,
  parseUrnV2,
  composeUrnV2,
} from '../../shared/lib/urn.js';
import { currentActorAmbiguity, publishActor, publishKeyOwner, runInChildActorScope } from '../../shared/lib/requestActor.js';
import { publishRequestCaller } from '../../modules/core/lib/auth/requestCaller.js';
import { installToolServing } from './toolServing.js';
import {
  ACTOR_NEUTRAL_TOOLS,
  namedSessionRefusalResult,
  SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS,
  unboundSessionWriteRefusal,
  withReadSessionField,
  withSessionField,
} from './sessionArgument.js';
export { SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS };
import {
  emitNodeUrnV2,
  safeEntityUrnV2,
} from '../../shared/lib/urnEmit.js';
import { portalUrlForUrn } from '../../shared/lib/portalUrl.js';
import { registerQuestionTools } from '../../modules/platform/mcp/questionTools.js';
import { registerAgentTaskTools } from '../../modules/proj/mcp/agentTaskTools.js';
import { registerTickerTools } from '../../modules/team/mcp/tickerTools.js';
import { registerStopSignalTools } from '../../modules/team/mcp/stopSignalTools.js';
import { registerChannelTools } from './channelTools.js';
import { registerChatRegisterTools } from './registerTools.js';
import { registerRunTools } from './runTools.js';
import { registerStartSessionTool, registerEndSessionTool } from './sessionTools.js';
import { registerSearchTool, registerCreateAppMemoryTool } from './searchAndAppMemoryTools.js';
import { registerResumeAndCastTools } from './resumeAndCastTools.js';
import { registerTeamChatTools } from './teamChatTools.js';
import { registerWorkerRosterTools } from './workerRosterTools.js';
import { registerWorkRecordTools } from './workRecordTools.js';
import { registerActiveMemoryTool, registerServerAppOrgTools, registerActiveScopeTool, registerWhoamiTool, oneLineText, workerPortalUrl } from './selectionTools.js';
import { registerSyncGraphTool } from './syncGraphTool.js';
import { registerWebPollTools } from '../../modules/platform/mcp/webPollTools.js';
import { registerGrantTools } from '../../modules/platform/mcp/grantTools.js';
import { registerGrantUseTools } from '../../modules/platform/mcp/grantUseTools.js';
import { registerSecretTools } from '../../modules/platform/mcp/secretTools.js';
// @modelcontextprotocol/node is pinned at 2.1.2 beside client and server at 2.4.0 on purpose: it is released on its own
// version line, 2.1.2 is its newest release (#5474), and its peer range (@modelcontextprotocol/server ^2.4.0) accepts 2.4.0.
import { db } from '../../shared/integrations/db/client.js';
import { chargeToolCall, toolChargeClass } from '../../modules/auth/lib/rateLimit/classCharge.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { workerCredentialToolRefusal } from '../workerCredentialSurface.js';
import { resolveNamedSessionOutcome, validateSessionBinding } from '../../modules/platform/lib/requestSessionBinding.js';
import { holdKeyOnNamedSession, saveSessionSelection, type SessionSelectionPatch } from '../../modules/platform/lib/mcpNamedSession.js';
import { bindCallSessionApp, withCallSessionApp } from '../../shared/lib/callSessionApp.js';
import { attachSessionApp } from './sessionApp.js';
import {
  type AppResolution,
} from '../../modules/auth/auth/user-app-resolution.js';
import {
  APP_SELECTION_ERROR_CODES,
  appSelectionError,
  type AppSelectionErrorEnvelope,
} from '../../modules/platform/mcp/app-selection-errors.js';
import { mcpLog } from './mcp-log.js';
import {
  refusalResult,
  withToolErrorBoundary,
} from '../../modules/core/mcp/toolError.js';
import { EVENT_CODE_REF_RE, RETIRED_ACTION_REF_RE } from '../../modules/core/mcp/eventCodeRef.js';
import { refNamesNothing } from '../../shared/lib/entityRef/refNamesNothing.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { moduleManifests } from '../modules.js';
import type { MemoryKeyHolder } from '../../modules/core/mcp/coreTools.js';
import {
  EDGE_DESCRIPTION_DOC,
} from '../../modules/core/mcp/coreToolShapes.js';
export { EDGE_DESCRIPTION_DOC };

export { SESSION_APP_CONFLICT } from './sessionTools.js';

/**
 * The way out that the more-than-one-App refusal names. It links a page about App selection only where the operator has
 * configured one (`AMALIT_MULTIPLE_APPS_DOCS_URL`); the server knows no docs host of its own (#7110).
 */
function multipleAppsWayOut(): string {
  const docsUrl = readRenamedEnv('MULTIPLE_APPS_DOCS_URL')?.trim();
  return `${docsUrl ? `See ${docsUrl} for guidance. Or call` : 'Call'} amalit_list_apps to see your accessible Apps and amalit_set_active_app to pick one.`;
}
import {
  canReadMemory,
  EXPLICIT_REF,
} from '../../modules/core/mcp/access-control.js';
import {
  isSessionLive,
  loadLastEventBySession,
} from '../../modules/platform/lib/sessionActivity.js';
import {
  AmbiguousLegacyUrnError,
} from '../../shared/lib/entityRef/errors.js';
import { isId } from '../../shared/lib/entityRef/shape.js';
import { resolveAgentRef } from '../../modules/platform/lib/entityRef/agentRef.js';
import { readAgentBindBriefing } from '../../modules/platform/lib/bootPrompt/agentBind.js';
import { resolveWorkerRef } from '../../modules/platform/lib/entityRef/workerRef.js';
import {
  WorkerNotFoundError,
} from '../../shared/lib/entityRef/errors.js';
import {
  renderWorkerContinuity,
  type RenderableContinuity,
} from '../../modules/team/lib/workerHandoff.js';
import { HADRON_SERVER_VERSION } from './deploymentInfo.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { lintWarningPageForNodeId, renderLintWarnings } from '../../modules/platform/lib/bootPromptLint.js';

import { isOwnerOrOrgMember } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
// #1005: the SHARED App-participation predicate (#943) — reused here so
// reconnect recovery admits exactly whom startSession admitted, rather than a
// narrower member-row copy that would drift from it.
import { isAppParticipant } from '../../modules/platform/lib/auth/appParticipantRead.js';
import {
  composeWorkerPrompt,
} from '../../modules/platform/api/graphql/schema/resolvers.worker.js';
// #1012 — durable per-client MCP selections (active App / active memory).
// Spec 049 Phase 1 — the active-organization ladder (D-2026-09-13-003).
import { resolveActiveOrg, type ActiveOrgResolution } from '../../modules/auth/lib/auth/activeOrg.js';
// Spec 049 Phase 3 — the search ladder on MCP.
import { resolveSearchScope, type SearchScopeResolution } from '../../modules/core/lib/scopes.js';
import {
  resolveNodeRefForAuth,
  safeEmitEntityUrnV2,
  loadMemoryUrn,
} from '../../modules/core/mcp/urnResolution.js';
import {
  type ResolvedEdge,
  resolveEdgeRefs,
} from '../../modules/core/mcp/edgeWriters.js';
export { resolveEdgeRefs, addEdge, replaceOutgoingEdges, describeEdgeUpdate } from '../../modules/core/mcp/edgeWriters.js';
export type { ResolvedEdge, AddEdgeResult, EdgeUpdateReadback } from '../../modules/core/mcp/edgeWriters.js';
import {
  activeAppByMcpSession,
  rememberConnectionBinding,
  liveConnectionBindings,
  connectionIsAmbiguous,
  registerMcpServerFactory,
  type McpServerInstanceOptions,
} from './transportRegistry.js';
export {
  closeMcpTransportsForShutdown,
  sweepIdleMcpTransports,
  reserveMcpSession,
  startMcpTransportSweepLoop,
  stopMcpTransportSweepLoop,
  sweepIdleMcpTransportsForTests,
  mcpTransportStateForTests,
  __resetReconnectCorrelationForTests,
  authenticateBoundMcpSession,
  handleMcpRequest,
  MCP_SERVING_MODE_SESSIONLESS,
  mcpServingMode,
  handleMcpSessionlessRequest,
  runSessionlessAdapter,
  handleMcpDelete,
} from './transportRegistry.js';
export type { McpSessionReservation } from './transportRegistry.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------


// Server-identity / deployment-info surface lives in ./deploymentInfo.js so
// the GraphQL resolvers (which this module imports, line ~77) can read it
// without a circular import. Imported above for the internal MCP uses below;
// other modules import the symbols straight from ./deploymentInfo.js.

/**
 * Test-only harness — invoke a registered MCP tool by name without
 * spinning up an HTTP transport. Behavioral tests use this to exercise
 * the full closure inside `createMcpServerInstance` (including `auth`
 * binding) while skipping the transport, JSON-RPC framing, and zod
 * validation that the SDK does in production.
 *
 * The SDK's `_registeredTools` is `private` at the type level but is a
 * plain object at runtime. Coupling is deliberately narrow — if the SDK
 * renames the field, this single helper breaks loudly, rather than
 * every behavioral test in the suite.
 */
export interface TestableMcpServer {
  callTool(
    name: string,
    args?: unknown,
  ): Promise<{ content: Array<{ type: string; text: string }> }>;
  callToolText(name: string, args?: unknown): Promise<string>;
  /**
   * A registered tool's DESCRIPTION — the prose an LLM reads when choosing the
   * tool, which is the only part of a tool that can rot with nothing going red
   * (#1034). Throws on an unregistered name rather than returning undefined, so
   * a renamed tool fails the assertion loudly instead of vacuously passing.
   */
  toolDescription(name: string): string;
  /** A parameter's registered zod schema — see the implementation (#1301). */
  toolParamSchema(name: string, param: string): { parse: (v: unknown) => unknown };
  toolParamDescription(name: string, param: string): string;
  /**
   * Every registered tool name (#1141).
   *
   * Exists so a test can assert an ABSENCE across the whole manifest rather
   * than name-by-name: `toolDescription` throws on an unregistered name, which
   * pins the eleven removed chatbot tools but says nothing about a twelfth one
   * being added later. A removal that can be undone by writing a new tool with
   * a new name is not a removal.
   */
  toolNames(): string[];
}

/**
 * #1301: the replay check of the governed MCP doors is `core`'s, beside its doors (#7499); tests read it from here.
 */
export { GOVERNED_MCP_DOOR_FIELDS, mcpDoorCanReplay } from '../../modules/core/mcp/governedDoorTools.js';
export { codedRefusalText } from '../../modules/core/mcp/toolError.js';

export function createTestableMcpServer(
  auth: AuthContext,
  opts?: {
    sessionId?: string;
    cachedAppResolution?: AppResolution | null;
    /** #1009 — simulate a session rebuilt from a stale id (a client reconnect). */
    isReconnect?: boolean;
    /** #1012 — the client instance id whose durable selections apply. */
    clientKey?: string | null;
    /** #1012 — a pre-authorized active-memory URN, as the boundary restores it. */
    restoredMemoryUrn?: string;
    /** Spec 049 Phase 1 — a re-authorized explicit active-org selection, as the boundary restores it. */
    restoredOrgId?: string;
    /** Spec 049 Phase 3 — a re-authorized active-scope selection, as the boundary restores it. */
    restoredScopeId?: string;
  },
): TestableMcpServer {
  const server = createMcpServerInstance(
    auth,
    () => opts?.sessionId,
    opts?.cachedAppResolution ?? null,
    {
      isReconnect: opts?.isReconnect,
      clientKey: opts?.clientKey,
      restoredMemoryUrn: opts?.restoredMemoryUrn,
      restoredOrgId: opts?.restoredOrgId,
      restoredScopeId: opts?.restoredScopeId,
    },
  );
  const tools = (server as unknown as {
    _registeredTools: Record<
      string,
      {
        handler: (
          args: unknown,
          extra: unknown,
        ) => Promise<{ content: Array<{ type: string; text: string }> }>;
        enabled: boolean;
        description?: string;
      }
    >;
  })._registeredTools;

  return {
    async callTool(name: string, args: unknown = {}) {
      const tool = tools[name];
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      if (!tool.enabled) throw new Error(`Tool disabled: ${name}`);
      return tool.handler(args, {});
    },
    toolDescription(name: string) {
      const tool = tools[name];
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      return tool.description ?? '';
    },
    toolNames() {
      return Object.keys(tools);
    },
    /**
     * A single PARAMETER's description (#1100).
     *
     * Tool descriptions were already testable; parameter descriptions were not,
     * and this repo leans on them heavily — `amalit_end_session.summary` read
     * "Summary of what was accomplished" while being display-only, which is a
     * footgun no test could see. Reads the registered zod shape rather than the
     * source text, so it tests what the CLIENT receives.
     *
     * Tolerates both shapes the SDK has used: an `inputSchema` ZodObject (has
     * `.shape`) and a bare raw-shape record. Throws rather than returning ''
     * for an unknown param — an empty string would make a missing description
     * indistinguishable from a wrong one, and this exists to catch wrong ones.
     */
    toolParamDescription(name: string, param: string) {
      const tool = tools[name] as unknown as {
        inputSchema?: { shape?: Record<string, { description?: string }> } & Record<
          string,
          unknown
        >;
      };
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      const schema = tool.inputSchema;
      const shape = (schema?.shape ?? schema) as
        | Record<string, { description?: string }>
        | undefined;
      const entry = shape?.[param];
      if (!entry) throw new Error(`Tool "${name}" has no parameter "${param}"`);
      return entry.description ?? '';
    },
    /**
     * A single parameter's registered zod SCHEMA. `callTool` invokes the
     * handler directly and skips the SDK's argument parsing, so a test that
     * needs to know what a tool ACCEPTS (a preprocessed shape such as
     * comma-separated tags) asks the schema instead (#1301).
     */
    toolParamSchema(name: string, param: string): { parse: (v: unknown) => unknown } {
      const tool = tools[name] as unknown as { inputSchema?: { shape?: Record<string, unknown> } & Record<string, unknown> };
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      const shape = (tool.inputSchema?.shape ?? tool.inputSchema) as Record<string, { parse: (v: unknown) => unknown }> | undefined;
      const entry = shape?.[param];
      if (!entry) throw new Error(`Tool "${name}" has no parameter "${param}"`);
      return entry;
    },
    async callToolText(name: string, args: unknown = {}) {
      const result = await this.callTool(name, args);
      return result.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
    },
  };
}

export function createMcpServerInstance(
  auth: AuthContext,
  getSessionId: () => string | undefined,
  cachedAppResolution: AppResolution | null,
  opts: McpServerInstanceOptions = {},
): McpServer {
  /**
   * #1012 — this client instance's stable id (`X-Amalit-Client-Id`), or null
   * when the client did not send one. Null means "do not persist": that client
   * keeps the pre-#1012 in-memory-only behaviour, so opting out costs nothing.
   */
  const clientKey = opts.clientKey ?? null;
  const sessionless = opts.sessionless === true;
  /**
   * #2605: under sessionless serving a caller with no stored-selection key keeps nothing from one request to the next,
   * so a successful `amalit_set_active_*` must not read as durable. Empty everywhere else.
   */
  const namedSessionId = opts.namedSessionId;
  const namedSessionRefused = opts.namedSessionRefused === true;
  const requestOnlyNote = sessionless && clientKey === null && !namedSessionId
    ? ' This selection applies to this request only: the connection holds no state between requests, and this caller has no stored selection (an OAuth login, or the X-Amalit-Client-Id header, gives one).'
    : '';

  /**
   * #1009 — this MCP session replaced one the client had already been using
   * (it presented a session id this server did not know and re-initialized).
   *
   * Every piece of per-session state below was reset by that, and the client
   * does not surface the reconnect to the agent driving it. So a refusal that
   * follows one is not the same event as a refusal on a genuinely fresh
   * session, and saying which it is turns "this tool is broken" into "say that
   * one thing again".
   */
  const isReconnect = opts.isReconnect ?? false;

  /**
   * Appended to per-session-state refusals so the cause is never guessed at.
   *
   * Phrased conditionally ("any … you had selected") because the detection
   * behind it is a deliberate over-approximation — see `isLikelyReconnect`.
   * Under a false positive this still says nothing untrue to a caller who had
   * no selection to lose.
   */
  const RECONNECT_NOTE =
    ' Note: this MCP connection was re-established (the previous session ended, ' +
    'typically because the server restarted). That RESET any active App or active ' +
    'memory you had selected — selections live only for the current connection, ' +
    'and clients re-connect without mentioning it. This is not a client ' +
    'limitation and nothing you did is wrong: re-select and continue.';
  // `tool` is Amalit's own positional registration method, installed by the gate below (see src/shared/mcp/amalitMcpServer.ts).
  const server = new McpServer(
    { name: 'hadron', version: HADRON_SERVER_VERSION },
    { capabilities: { tools: {} } },
  ) as AmalitMcpServer;

  /**
   * "Worker Name (session <id>)" for each session, in order — for refusals and
   * receipts that must let the caller recognise which binding is theirs.
   */
  const describeBoundSessions = async (sessionIds: readonly string[]): Promise<string> => {
    const rows = await db.session.findMany({
      where: { id: { in: [...sessionIds] } },
      select: { id: true, worker: { select: { name: true } }, agent: { select: { name: true } } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return sessionIds
      .map((id) => {
        const r = byId.get(id);
        const who = r?.worker?.name ?? (r?.agent?.name ? `agent ${r.agent.name}` : r ? 'no worker (plain session)' : 'unknown');
        return `${who} (session ${id})`;
      })
      .join(', ');
  };

  /**
   * #1701 — the start-session receipt's warning when this bind left the
   * connection bound to MORE than one actor. Best-effort: it runs after the
   * session committed, so a failure costs the note, never the session id.
   */
  const sharedConnectionWarning = async (mcpSessionId: string, startedId: string): Promise<string> => {
    try {
      const live = await liveConnectionBindings(mcpSessionId, auth);
      if (!connectionIsAmbiguous(mcpSessionId, live)) return '';
      const others = live.filter((b) => b.sessionId !== startedId).map((b) => b.sessionId);
      const already = others.length
        ? `was already bound to ${await describeBoundSessions(others)}`
        : 'has carried other callers whose sessions have since ended';
      return (
        `\n\n⚠ SHARED CONNECTION: this MCP connection ${already}. ` +
        'Your host is carrying more than one chat session over it, so it can no longer tell which of them sends ' +
        `a request. Pass session: "${startedId}" on EVERY write (node, edge, comment, task and object tools, ` +
        'team chat, worklog). A write without it is refused SESSION_AMBIGUOUS rather than credited to the wrong ' +
        'worker (#1701). Reads need nothing.'
      );
    } catch {
      return '';
    }
  };

  /**
   * #5857 (H2): the actor-neutral tools that do NOT take `session` on the sessionless path, and why. Everything else in
   * the neutral list takes it; a test walks the registered tools, so a tool added without the argument and not listed
   * here fails (the rule is fail-closed, like the writer gate above).
   */
  const SESSIONLESS_NO_SESSION_ARGUMENT = SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS;
  const namedSessionRefusal = namedSessionRefusalResult;
  /**
   * #7757: a session NAMED in a tool's own argument (`session`, or `amalit_end_session`'s `id`) by handle is turned into its
   * id here, through the one resolver ({@link resolveNamedSessionOutcome}: id first), before the gate or the tool judges
   * it, so every check and write downstream sees an id. A name that resolves to nothing is left as it was, for the gate
   * and the tool to refuse as they always did (an ended session's id keeps its late-metrics path).
   */
  const canonicalSessionArgument = async (input: unknown, argumentName: string): Promise<unknown> => {
    const named = (input as Record<string, unknown> | undefined)?.[argumentName];
    if (typeof named !== 'string' || named.length === 0) return input;
    const { binding } = await resolveNamedSessionOutcome(db, auth, named);
    return binding && binding.sessionId !== named ? { ...(input as object), [argumentName]: binding.sessionId } : input;
  };
  /**
   * #5857: write a selection onto the named session, or answer a tool error. The selection already applies to THIS
   * request, but it vanishes with it, so a write that did not land must not read as success: the next call naming the
   * session would run in the old selection while the caller believes the new one.
   */
  const persistNamed = async (patch: SessionSelectionPatch) => {
    if (!namedSessionId) return null;
    const outcome = await saveSessionSelection(db, namedSessionId, patch);
    if (outcome === 'stored') return null;
    if (outcome === 'failed') mcpLog('warn', 'named_session_selection_write_failed', { userId: auth.userId });
    return refusalResult(
      '[selection_not_stored] The selection was NOT stored on your named session ' +
        (outcome === 'gone' ? '(it has ended or been deleted since this request began)' : '(the database refused the write)') +
        '. It applied to this request only, so your next call naming the session runs in the selection it had before. Nothing else was changed.',
    );
  };
  /** Tools whose own required argument names the caller's session under another name. */
  const SESSION_ARGUMENT: Record<string, string> = { amalit_end_session: 'id' };
  /**
   * #1697 — tools with an explicit "write as the HUMAN" argument. `true`
   * there (with no session named) answers the ambiguity question itself: the
   * caller chose nobody, so the call proceeds with the actor cleared rather
   * than refused SESSION_AMBIGUOUS on a shared connection. It picks no
   * worker and changes no credential or session scope (`auth` is untouched).
   * A session named alongside it is settled as usual, and the tool refuses
   * the conflict.
   */
  const EXPLICIT_HUMAN_ARGUMENT: Record<string, string> = { amalit_channel_post: 'asMe', amalit_team_chat_post: 'asMe' };

  /**
   * Settle the actor for one tool call (#1701). A named session that validates
   * becomes the actor; a named session that does not is refused when the
   * argument is the gate's own, and left to the tool when the tool defines it
   * (its handler already refuses an unusable session) — either way the call
   * never writes as the connection's worker. With no session named, an
   * ambiguous connection refuses. Returns a refusal, or null to proceed.
   */
  /**
   * amalit-server#9074 (QGV = A; cor:aut:020:02): before each tool call, a user's call inside a session of an App is marked
   * with that App (held per call in the dispatch-boundary holder, `shared/lib/callSessionApp.ts`; never a field of the shared
   * `auth`), which the MCP memory gates read to refuse the person's own personal and private memory of
   * another App. The session is the one the request is in (named on it, or stored on the connection); a request that names none
   * is credited to the one session the connection started and still holds. A connection that holds several is not credited
   * (the #1701 gate already refuses its unnamed writes) and the call stays as it was. MCP only: nothing sets this for GraphQL.
   */
  const attachCallSessionApp = async (named?: string | null): Promise<void> => {
    if (!auth.userId) { bindCallSessionApp(undefined); return; }
    let credited: string | null = null;
    if (!named && !mcpRequestSessionContext(auth).sessionId) {
      const mcpSessionId = getSessionId();
      if (mcpSessionId) {
        // #9126 (choice: a note, no cache): one indexed read of the connection's live bindings per call that names no session.
        // Cache it per request only if it is ever measured as a cost.
        const live = await liveConnectionBindings(mcpSessionId, auth);
        if (live.length === 1 && !connectionIsAmbiguous(mcpSessionId, live)) credited = live[0].sessionId;
      }
    }
    await attachSessionApp(db, auth, { named, credited });
  };

  const settleCallerSession = async (
    toolName: string,
    named: unknown,
    toolOwnsArgument: boolean,
    onBound?: (id: string) => void,
  ): Promise<{ isError: true; content: Array<{ type: 'text'; text: string }> } | null> => {
    if (typeof named === 'string' && named.length > 0) {
      // #3818 / Xenophon6764807646: end's id is a historical target, not presentation of an execution binding.
      // Preserve its existing late-metrics path. A presented header/retained binding is validated independently.
      if (toolName === 'amalit_end_session' && toolOwnsArgument) {
        const target = await db.session.findUnique({ where: { id: named }, select: { endedAt: true } });
        if (target?.endedAt) {
          publishActor({ workerId: null, agentId: null });
          return null; // The handler still applies the ordinary session-write gate before changing anything.
        }
      }
      const valid = await validateSessionBinding(db, auth, named);
      if (valid) {
        onBound?.(valid.sessionId);
        publishActor(valid.actor);
        return null;
      }
      publishActor({ workerId: null, agentId: null });
      if (toolOwnsArgument) return null;
      return unboundSessionWriteRefusal(toolName, named);
    }
    const ambiguous = currentActorAmbiguity();
    if (!ambiguous) return null;
    return {
      isError: true as const,
      content: [{
        type: 'text' as const,
        text:
          `[session_ambiguous] ${toolName}: this MCP connection carries live sessions for ` +
          `${await describeBoundSessions(ambiguous)}, and has carried more than one caller (a chat session ` +
          'whose own session has ended may still be calling). Your host is sharing one connection between ' +
          'several chat sessions, so the server cannot tell which of them sent this call, and will not guess. Nothing ' +
          'was written. Pass session: "<your session id>" (amalit_whoami lists yours; it is the id ' +
          'amalit_start_session returned to YOU), or end the sessions that are no longer in use (#1701).',
      }],
    };
  };

  {
    type ToolCallback = (args: unknown, extra: unknown) => unknown;
    const sdkRegisterTool = (...args: unknown[]) => registerLegacyTool(server, args);
    // Every registered handler (including reads and caller-session settlement)
    // gets this outer boundary before the SDK can stringify a database fault.
    const registerTool = (...args: unknown[]) => {
      const cbIndex = args.length - 1;
      const toolName = args[0] as string;
      const handler = args[cbIndex] as ToolCallback;
      // #9611: the closed rate-class table (`classTable.ts`). A tool it does not list refuses registration; a tool whose row is
      // `charged-here` is charged below, before its handler. A tool that calls a charged field is charged by the field, once.
      const chargeClass = toolChargeClass(toolName);
      // #1880 (S3): a worker session's credential calls the tools of one closed table and names no other session. Here,
      // before the actor is settled, so a refused call writes nothing (it reads only the session a named handle resolves to, #8094) and no tool can be registered around it.
      // #8094 (item 9 of #7702): a session named by its handle is judged by the id it resolves to, so the credential's own
      // session is its own by either spelling and any other session's handle still resolves to another id and is refused.
      // Only a credential's call pays the read; the handler still gets the input as sent.
      const guarded = withToolErrorBoundary(toolName, async (input, extra) => {
        // #9074: inside the error boundary, so a fault reading the session answers the generic internal error, never its raw text.
        await attachCallSessionApp();
        if (chargeClass) await chargeToolCall(chargeClass, auth, db, auth); // queued per request (`auth`), as a GraphQL operation's fields are
        let judged = input;
        if (auth.workerCredential) {
          judged = await canonicalSessionArgument(judged, 'session');
          if (SESSION_ARGUMENT[toolName]) judged = await canonicalSessionArgument(judged, SESSION_ARGUMENT[toolName]);
        }
        return workerCredentialToolRefusal(auth, toolName, judged) ?? handler(input, extra);
      });
      // #5814 (cor:agt:070:07): every tool call an App key makes is a use of it, answered or refused. This is the one
      // dispatch boundary, outside the error boundary, so a refusal result and a thrown fault both reach it.
      // Read per call: `auth` is the connection's, refreshed per request.
      // #6715 fix forward: each call opens its own access-map memo (memoryAccessMemo.ts), here and nowhere else, so a map
      // never outlives the call that built it.
      // #9074: and its own session-App holder, so a call in a batch never reads a sibling's.
      // The request's own session App is bound here, for EVERY tool, before any wrapper runs (a fail-safe default: a tool that
      // reaches the gates by some other path still sees the session the request is in); the wrappers refine it for a session the call names.
      args[cbIndex] = (...callArgs: [unknown, unknown]) => withCallSessionApp(async () => {
        return withMemoryAccessMemo(() => auth.appKeyId && auth.appId
          ? recordedMcpToolCall(db, { appKeyId: auth.appKeyId, appId: auth.appId }, async () => guarded(...callArgs))
          : guarded(...callArgs));
      });
      return sdkRegisterTool(...args);
    };
    (server as unknown as { tool: (...args: unknown[]) => unknown }).tool = (...args: unknown[]) => {
      const name = args[0] as string;
      if (ACTOR_NEUTRAL_TOOLS.has(name)) {
        const index = args.length - 1;
        const callback = args[index] as ToolCallback;
        const shapeIndexNeutral = args.findIndex((a, i) => i > 0 && i < index && typeof a === 'object' && a !== null);
        let shape = shapeIndexNeutral >= 0 ? args[shapeIndexNeutral] as Record<string, unknown> : undefined;
        // #5857 (H2): on the sessionless path every read tool that resolves a selection takes the `session` argument, the
        // way the writers do through the gate below. The request layer has already resolved it (and refused a name that
        // is not one of the caller's open sessions) before this call runs; the argument is spent here so the tool never
        // sees a field it did not declare. Sessionful serving keeps its tool shapes exactly as they were.
        const addsSession = sessionless && shape !== undefined && !('session' in shape) && !SESSIONLESS_NO_SESSION_ARGUMENT.has(name);
        if (addsSession) {
          shape = withReadSessionField(shape!);
          args[shapeIndexNeutral] = shape;
        }
        args[index] = async (input: unknown, extra: unknown) => {
          if (namedSessionRefused || mcpAppKeyBindingRefused(auth)) return namedSessionRefusal(name);
          if (!addsSession && shape && 'session' in shape) input = await canonicalSessionArgument(input, 'session');
          // #9074: a session this read names in its own `session` argument decides for the call, when the caller holds it.
          const namedRead = !addsSession && shape && 'session' in shape ? (input as Record<string, unknown> | undefined)?.session : undefined;
          const namedReadSession = typeof namedRead === 'string' && namedRead.length > 0 ? (await validateSessionBinding(db, auth, namedRead))?.sessionId ?? null : null;
          await attachCallSessionApp(namedReadSession);
          // #6909: a read that names a session acts in it, not as the person: it is served no held personal key (fail closed;
          // the request layer published the caller, `bindPresentedSession`).
          if (namedReadSession) publishKeyOwner(null);
          if (addsSession && input && typeof input === 'object') {
            const { session: _named, ...rest } = input as Record<string, unknown>;
            input = rest;
          }
          // Preserve the neutral callback's original actor scope. Only the optional finalizer gets a child scope.
          const result = await callback(input, extra);
          const named = shape && 'session' in shape ? (input as Record<string, unknown> | undefined)?.session : undefined;
          return runInChildActorScope(() => appendDeliveryPending(result, {
            ...scopeCtx(), ...mcpRequestSessionContext(auth), appKeyId: auth.appKeyId ?? undefined,
            impersonation: auth.impersonation ?? undefined,
          }, typeof named === 'string' && named.length > 0 ? named : undefined));
        };
        return registerTool(...args);
      }
      const cbIndex = args.length - 1;
      const callback = args[cbIndex] as ToolCallback;
      // The parameter shape is the first plain object after the name. Since SDK
      // 2.x (#2605) the only accepted form is (name, description, shape,
      // handler): registerLegacyTool refuses any other at registration, so a
      // tool that adds annotations fails at boot until the shim learns them.
      const shapeIndex = args.findIndex((a, i) => i > 0 && i < cbIndex && typeof a === 'object' && a !== null);
      if (shapeIndex < 0) {
        throw new Error(`#1701: tool ${name} is gated as a writer but declares no parameter shape to carry session`);
      }
      const argumentName = SESSION_ARGUMENT[name] ?? 'session';
      const shape = args[shapeIndex] as Record<string, unknown>;
      const toolOwnsArgument = argumentName in shape;
      if (!toolOwnsArgument) {
        args[shapeIndex] = withSessionField(shape);
      }
      // Each call settles its actor in a scope of its OWN (PR #1702 review,
      // Codex P1): the SDK dispatches a JSON-RPC batch's calls concurrently
      // under the POST's one holder, so publishing into that holder let one
      // call's named session stamp a sibling's write, or clear the ambiguity
      // an unnamed sibling was about to be refused on.
      // #6360 — a committed node write's warnings follow the tool's own text; a refused call carries none.
      const callWarned = async (input: unknown, extra: unknown) => {
        const { result, filed } = await collectNodeWriteWarnings(async () => callback(input, extra));
        if (filed.length === 0 || (result as { isError?: boolean }).isError) return result;
        const ctx: TaskWarningsContext = {
          ...scopeCtx(), ...mcpRequestSessionContext(auth), appKeyId: auth.appKeyId ?? undefined,
          impersonation: auth.impersonation ?? undefined,
        };
        await emitNodeWriteWarnings(ctx, filed);
        const answer = result as { content: { type: 'text'; text: string }[] };
        const [first, ...rest] = answer.content;
        return { ...answer, content: [{ ...first, text: `${first.text}${renderTaskWarnings(ctx.taskWarnings)}` }, ...rest] };
      };
      args[cbIndex] = (input: unknown, extra: unknown) =>
        runInChildActorScope(async () => {
          // #5857: a named session that did not validate is refused before the gate reads or writes anything.
          // hadron-internal#122 (cor:aut:020:02): so is a pure App key's on a sessionful connection, named on `initialize`
          // or on this request (read per call: `auth` is the connection's, refreshed per request), never served unbound.
          // Every tool answers so, amalit_whoami and amalit_server_info included: the key recovers by naming a live session
          // on its next request, which decides for itself (mcpGateSessionBinding).
          if (namedSessionRefused || mcpAppKeyBindingRefused(auth)) return namedSessionRefusal(name);
          // #2176: this tool call's own validated user (auth is the connection's, refreshed per request),
          // published in the call's own scope like its Worker, so a batch sibling cannot overwrite it.
          // #6909: with it, the caller a held personal key may be served to (none for a bound or refused session).
          publishRequestCaller(auth);
          input = await canonicalSessionArgument(input, argumentName);
          const named = (input as Record<string, unknown> | undefined)?.[argumentName];
          const humanArgument = EXPLICIT_HUMAN_ARGUMENT[name];
          const asHuman = humanArgument !== undefined && (input as Record<string, unknown> | undefined)?.[humanArgument] === true;
          if (asHuman && !(typeof named === 'string' && named.length > 0)) {
            // #9126: this early return skips this wrapper's own attachCallSessionApp below. The call is still bound: the dispatch
            // boundary attaches the request's session App before any wrapper runs (pinned in sessionAlone9126.test.ts). Both tools
            // are registered off today; an issue that re-enables them must keep a case for an asMe post in a session of another App.
            publishActor({ workerId: null, agentId: null });
            return await callWarned(input, extra);
          }
          let footerSession = typeof named === 'string' && named.length ? undefined : mcpRequestSessionContext(auth).sessionId;
          let boundByArgument = false;
          const refusal = await settleCallerSession(name, named, toolOwnsArgument, id => { footerSession = id; boundByArgument = true; });
          if (refusal) return refusal;
          // #6909: a call bound to a session by its own argument acts in that session, not as the person: no personal key.
          if (boundByArgument) publishKeyOwner(null);
          // #7757 (ruling QVC, "refuse with a typed error"): a write whose session HEADER names no resolvable session is
          // refused, never credited to nobody. A session named in the call's own argument that resolves answers for the
          // call. The one tool exempted HERE is `amalit_end_session` (its late-metrics path for an ended session). Reads,
          // `amalit_start_session` and `amalit_resume_session` are neutral tools: they take the other wrapper and never
          // reach this gate, so a stale header cannot lock a caller out of them.
          if (!boundByArgument && name !== 'amalit_end_session' && auth.requestSession?.headerRefused === true) return namedSessionRefusal(name);
          // #9074: the session the call is in, bound for this call only: the one it named (accepted just above), else the request's.
          await attachCallSessionApp(boundByArgument ? footerSession ?? null : null);
          // #1769: the gate's own argument is spent once the actor is settled.
          // A tool that spreads its args into a write (the governed doors) would
          // otherwise carry it into the node row. Only when the gate added it:
          // a tool that declares the argument itself still receives it.
          if (!toolOwnsArgument && input && typeof input === 'object') {
            const { [argumentName]: _settled, ...rest } = input as Record<string, unknown>;
            return await appendDeliveryPending(await callWarned(rest, extra), {
              ...scopeCtx(), ...mcpRequestSessionContext(auth), sessionId: footerSession ?? undefined, appKeyId: auth.appKeyId ?? undefined,
              impersonation: auth.impersonation ?? undefined,
            });
          }
          return await appendDeliveryPending(await callWarned(input, extra), {
            ...scopeCtx(), ...mcpRequestSessionContext(auth), sessionId: footerSession ?? undefined, appKeyId: auth.appKeyId ?? undefined,
            impersonation: auth.impersonation ?? undefined,
          });
        });
      return registerTool(...args);
    };
  }

  // #5814 (cor:agt:070:07, specs FIT #171583): two refusals never reach a tool handler, so the boundary above cannot see them, yet
  // each is a call the platform refused after the key authenticated. (1) The SDK refuses invalid arguments in `validateToolInput`
  // (the client reads an `Input validation error` result). (2) It throws a JSON-RPC invalid-params error from `tools/call` itself
  // for an unknown or disabled tool. Both record `mcp` / `INVALID_PARAMS` (the JSON-RPC code the client reads) and rethrow, so the
  // client's answer is unchanged. The SDK methods are patched through casts and checked here, so a rename fails at once, loudly.
  installToolServing(server, {
    inFlight: opts.inFlight,
    refuseHostKey: async () => {
      if (auth.appKeyId && auth.appId) await refuseHostKeyOnMcp(db, { appKeyId: auth.appKeyId, appId: auth.appId });
    },
    recordInvalidParams: async () => {
      if (auth.appKeyId && auth.appId) await recordHostKeyUseApart(db, { appKeyId: auth.appKeyId, appId: auth.appId }, 'mcp', { refusedCode: 'INVALID_PARAMS' });
    },
    appId: () => auth.appId ?? null,
  });

  // Per-session state — this server instance is built once per MCP session
  // (see the createMcpServerInstance call sites), so this closure variable is
  // genuinely per-session. Set via `amalit_set_active_memory`. Spec 022 D4a kept it
  // advisory; spec cor:api:060 (amalit_run_task) is its first server-side reader,
  // consuming it as the default memory scope when a by-name run gives no
  // `memory` hint. Spec-022 URN-input tools still MUST NOT fall back to it —
  // they require a fully-qualified URN.
  // #1012: seeded from this client's durable selection when it sent an
  // X-Amalit-Client-Id and the memory still passes the read gate. Undefined
  // otherwise, which is the pre-#1012 behaviour.
  let activeMemoryUrn: string | undefined = opts.restoredMemoryUrn;

  // Spec 049 Phase 1 — the EXPLICITLY selected active organization
  // (`amalit_set_active_org`). Rung 3 of the ladder in lib/auth/activeOrg.ts:
  // a named org and an org-owned active App both outrank it, so it is only
  // consulted when neither applies. Seeded from the client's durable selection
  // (re-authorized at the boundary) like the memory above; undefined otherwise.
  let activeOrgId: string | undefined = opts.restoredOrgId;

  // Spec 049 Phase 3 — the session's ACTIVE SCOPE (`amalit_set_active_scope`):
  // rung 2 of the search ladder, outranked only by a scope named in the call.
  // Seeded from the client's durable selection (re-authorized at the boundary).
  let activeScopeId: string | undefined = opts.restoredScopeId;

  /**
   * The MCP search ladder (D-2026-09-13-002): a scope named in the call › the
   * session's active scope › the active App (`app`) › the active organization
   * (`global`) › the user-owned view.
   *
   * An EXPLICIT memory selector in the call (memoryUrn / memoryUrns /
   * allMemories / parentRel) is a per-call choice and outranks the AMBIENT
   * rungs — a caller who named a memory must not have an ambient default
   * silently shrink it to nothing (`cor:acl:020:03` rule 5's surprise, and the
   * `amalit_find_nodes(memoryUrn: …)` call every project's AGENTS.md makes) —
   * but a scope NAMED in the same call still applies and intersects.
   */
  const mcpSearchScope = async (
    scopeArg: string | undefined,
    hasExplicitSelector: boolean,
  ): Promise<SearchScopeResolution | null> => {
    if (!scopeArg && hasExplicitSelector) return null;
    // A pure App key's organization is its credential (cor:api:100) — the same
    // answer amalit_server_info gives it — so `global` resolves to it rather
    // than to the user-owned view (Codex + Copilot on PR #1161).
    let activeOrg: ActiveOrgResolution | null = null;
    if (auth.userId && !auth.impersonation) {
      activeOrg = await currentActiveOrg();
    } else if (auth.appId && !auth.userId) {
      const app = await db.app.findUnique({ where: { id: auth.appId }, select: { organizationId: true } });
      activeOrg = app?.organizationId ? { kind: 'org', organizationId: app.organizationId, source: 'app' } : { kind: 'user-owned' };
    }
    return resolveSearchScope(scopeCtx(), {
      scopeArg,
      appId: auth.appId ?? null,
      storedScopeId: activeScopeId ?? null,
      ambient: true,
      activeOrg,
    });
  };

  /**
   * Resolve the caller's active organization by the shared ladder, with this
   * session's inputs: the pinned App (`auth.appId`, which for a user principal
   * is the selection and for an App key is the credential) and the explicit
   * selection above. Phase 3's scope ladder consumes this; Phase 1 reports it.
   */
  const currentActiveOrg = (namedOrgId?: string | null) =>
    resolveActiveOrg(db, {
      userId: auth.userId!,
      namedOrgId,
      activeAppId: auth.appId ?? null,
      selectedOrgId: activeOrgId ?? null,
      restrictToOrgId: auth.impersonation?.orgId,
    });

  /**
   * Member orgs as `- <urn> (<name>)` lines, for surfaces that must say what IS
   * available. #1412 review hardening, two ways tenant-editable text can abuse
   * a diagnostic an agent reads on every connection:
   * - `Organization.name` accepts CR/LF, and these lines ride inside
   *   line-parsed output (`server_info`, the ORG_REQUIRED/org_not_found
   *   refusals) — control characters collapse to a space so one org can never
   *   forge an extra line (e.g. a second `server:` row).
   * - Memberships and names are unbounded, so the block AND its query are
   *   capped: findMany takes MEMBER_ORG_LINES rows (name-ascending,
   *   deterministic) with a sibling count() for the exact omitted figure,
   *   each name at ORG_NAME_RENDER_MAX chars — a connection-time diagnostic
   *   must not scale its database transfer with the membership count.
   */
  const MEMBER_ORG_LINES = 10;
  const ORG_NAME_RENDER_MAX = 100;
  const renderMemberOrgs = async (orgIds: string[]): Promise<string> => {
    if (orgIds.length === 0) return '  (no organization memberships)';
    const where = { id: { in: orgIds }, deletedAt: null };
    const [orgs, total] = await Promise.all([
      db.organization.findMany({
        where,
        select: { urn: true, name: true },
        orderBy: { name: 'asc' },
        take: MEMBER_ORG_LINES,
      }),
      db.organization.count({ where }),
    ]);
    const oneLine = (name: string) => oneLineText(name, ORG_NAME_RENDER_MAX);
    const lines = orgs.map((o) => `  - ${safeEmitEntityUrnV2('org', o.urn)} (${oneLine(o.name)})`);
    if (total > orgs.length) {
      lines.push(`  … and ${total - orgs.length} more not shown`);
    }
    return lines.join('\n');
  };

  // Spec 026 — has the session called `amalit_list_apps` or `amalit_set_active_app`,
  // or had a regime-(b) `initialize` envelope attempted? Toggles which
  // error fires when a multi-App user calls an App-scoped tool without
  // selection: typed `no_active_app` (new) vs. legacy
  // `multiple_apps_resolved` text (FR-016 fall-through for un-migrated
  // clients). The legacy text is preserved verbatim in the helper so
  // SC-003 can track adoption — operators watching for the legacy phrase
  // in logs / client traces see the migration trend.
  let engagedWithNewSurface = false;

  /** Restore connection selection without auto-selecting or requiring one (#1597). */
  function restoreSelectedApp(): void {
    if (auth.appId || !auth.userId) return;
    const sid = getSessionId();
    const sel = sid ? activeAppByMcpSession.get(sid) : undefined;
    if (sel) {
      auth.appId = sel.appId;
      auth.organizationId = sel.organizationId ?? undefined;
      // #7039: as in pinActiveApp, a map built earlier in this call answered without the App.
      forgetMemoizedMemoryAccess();
    }
  }

  /**
   * Spec 026 — resolve the active App for an App-scoped tool call.
   * Returns `null` when the caller can proceed (auth.appId set, possibly
   * via a freshly applied session-scoped selection). Returns an MCP
   * tool-error envelope when the caller has no App scope.
   *
   * Mutates `auth.appId` / `auth.organizationId` when a session-scoped
   * selection becomes active — so the existing tools' `if (!auth.appId)`
   * checks downstream pass without per-tool plumbing.
   */
  function requireAppScope(): AppSelectionErrorEnvelope | null {
    restoreSelectedApp();
    if (auth.appId) return null;
    if (!auth.userId) return null; // truly unauth — let existing checks handle it
    const sid = getSessionId();

    if (cachedAppResolution?.kind === 'multi-app') {
      // TODO(US3 — revocation cascade): cachedAppResolution is captured at
      // session-init and may go stale within a long-lived session. A user
      // whose multi-App status changes mid-session (one revocation reduces
      // them to single-App; new install widens them to multi-App) won't
      // see the cache invalidate. US3's revocation work is the natural
      // place to add a per-call re-resolve OR an invalidation hook on
      // AppMember mutations.
      if (engagedWithNewSurface) {
        const message =
          `No active Amalit App. Call amalit_list_apps to see options, then amalit_set_active_app with the one you want. ${NO_ACTIVE_APP_HINT}` +
          (isReconnect ? RECONNECT_NOTE : '');
        mcpLog('warn', 'no_active_app_typed_error', {
          userId: auth.userId,
          mcpSessionId: sid,
          // #1009: `engaged` is emitted as a FIELD on both branches so SC-003's
          // adoption metric can be read off structured logs. Inferring it from
          // which error TEXT fired is biased: `engagedWithNewSurface` is
          // per-transport-session and a reconnect resets it, so a migrated
          // client that reconnects is counted as un-migrated — and the longer a
          // client runs, the more often it is miscounted.
          engaged: true,
          reconnect: isReconnect,
        });
        return appSelectionError(APP_SELECTION_ERROR_CODES.NO_ACTIVE_APP, message);
      }
      // FR-016 fall-through for un-engaged callers. The MULTIPLE_APPS_RESOLVED
      // code carries the literal `multiple_apps_resolved` token in the
      // envelope's `[<code>]` prefix so SC-003's production-log grep
      // continues to work even when the legacy spec-025 HTTP 409 path is
      // gone.
      const message =
        `User has more than one Amalit App; this MCP client does not support App selection. ${multipleAppsWayOut()}` +
        (isReconnect ? RECONNECT_NOTE : '');
      mcpLog('warn', 'multiple_apps_resolved_fallthrough', {
        userId: auth.userId,
        mcpSessionId: sid,
        // See the sibling branch: `engaged` is the metric, not the phrase. On a
        // RECONNECT this false is untrustworthy as an adoption signal — the
        // flag was reset with the session, not by an un-migrated client — so
        // SC-003 should read `engaged` and exclude `reconnect: true` rows.
        engaged: false,
        reconnect: isReconnect,
      });
      return appSelectionError(APP_SELECTION_ERROR_CODES.MULTIPLE_APPS_RESOLVED, message);
    }

    return null; // zero-App or other path — fall through
  }

  /**
   * #1005 — make an App the session's active one, for both the in-process
   * selection map and this closure's `auth`.
   *
   * Extracted from `amalit_set_active_app` so every pinning path writes the
   * SAME two places. A path that set only `auth.appId` would work until the
   * next tool call re-entered `requireAppScope` on a different code path, and
   * one that set only the map would leave `auth.appId` unset for the delegating
   * resolvers — both are silent half-fixes.
   */
  function pinActiveApp(
    appId: string,
    organizationId: string | null,
    reason: 'selection' | 'worker_bind' | 'session',
  ): void {
    const sid = getSessionId();
    if (sid) activeAppByMcpSession.set(sid, { appId, organizationId });
    auth.appId = appId;
    auth.organizationId = organizationId ?? undefined;
    // #7039 (Riana P3 1 and 2): a memory access map built earlier in this tool call answered for the old App.
    forgetMemoizedMemoryAccess();
    mcpLog('info', 'active_app_pinned', { userId: auth.userId, mcpSessionId: sid, appId, reason });
  }

  /**
   * #1005 — recover App scope from an Amalit session the caller names.
   *
   * The active-App selection is per-MCP-TRANSPORT-session in-process state
   * (`activeAppByMcpSession`, keyed on the transport's session id, cleared on
   * close). MCP transport sessions are re-created transparently under the
   * client — a server restart answers a stale id with the recoverable 404 and
   * the client silently re-initializes (findings:mcp-stale-session-400-vs-404).
   * The selection does NOT survive that, so a multi-App user's App-scoped calls
   * succeed for a while and then start failing mid-conversation with
   * `multiple_apps_resolved`, with nothing in the transcript to explain it.
   *
   * An Amalit `Session` row is the durable anchor the agent still holds across
   * that reconnect: it carries `appId`, and the agent has its id because it
   * started it. So when a tool is handed one, resolve the App from it rather
   * than declaring the user's App set ambiguous.
   *
   * Gated, not inferred, on three things:
   *
   *   1. the session is the CALLER'S OWN (`session.userId === auth.userId` — an
   *      App-key-created session has a null userId and never matches), so a
   *      session id is not a capability someone else can quote;
   *   2. the App is still live (not soft-deleted, not uninstalled — the same
   *      lifecycle filter `resolveUserApps` applies);
   *   3. the caller is STILL a participant, re-checked through
   *      `isAppParticipant` — the SAME predicate `startSession` used to admit
   *      them (#943). Re-checked rather than trusted from the session row,
   *      because the row records where the session was attributed and outlives
   *      the authorization that permitted it (#475 — revoked membership must
   *      not authorize).
   *
   * Gate 3 is the shared predicate rather than a direct `AppMember` lookup on
   * purpose (PR #1007 review, Codex + Copilot): participation also admits an
   * org CONTRIBUTOR+ and the owner of a user-owned App, so a bespoke
   * member-row check would let those callers start a session and pin an App,
   * then silently refuse to restore it after a reconnect — a gate that drifts
   * from the one beside it, which is the failure AGENTS.md's first
   * authorization invariant names.
   *
   * So this can only re-establish scope the caller could have set by hand with
   * `amalit_set_active_app`; it never widens reach. A no-op when there is no
   * session argument, when the session already names the pinned App, or when
   * any gate fails — the caller then falls through to `requireAppScope`'s
   * normal error.
   *
   * #1037: it also OVERRIDES an existing pin, which it previously deferred to.
   * The pin is the user's active-App SELECTION, and any later bind in another
   * App silently re-points it — so `amalit_record_work` compared an Amalit Dev
   * Team session against Micromentor Eng Team and refused, blaming the session,
   * which was the one part that was correct. An explicitly-passed session names
   * its App unambiguously through its worker; connection state is the fallback
   * for callers who named nothing, and must never outrank a caller who did.
   * Every gate below still runs, so adopting the session's App cannot reach an
   * App the caller could not have selected by hand.
   *
   * Deliberately confined to `auth.userId` callers. For a pure App-key
   * principal `auth.appId` is a CREDENTIAL, not a selection
   * (findings:auth-appid-credential-vs-selection) — it IS that App, and no
   * session argument may re-point it.
   */
  /**
   * #1081 — touch a session the caller just drove, so the reaper counts it live.
   *
   * ## Why this exists
   *
   * The reaper measures last activity as the greatest of `startedAt`,
   * `updatedAt`, and the newest UsageEvent attributed to the session
   * (`reapSessions.ts`). On the MCP desktop track a user-credential caller
   * usually has NO transport binding — the worker session is created by
   * `amalit_start_session` mid-conversation, long after the HTTP connection was
   * established, so it can never appear in an `X-Amalit-Session` header. With
   * `auth.sessionId` null, every usage event is unattributed and nothing bumps
   * `updatedAt`.
   *
   * The result was a heartbeat by ACCIDENT: the only MCP-path write that
   * touched the Session row was `amalit_record_work(kind:'pr')` denormalizing
   * `Session.prNumber` — a display-only field update. So a worker who opens PRs
   * stayed alive and a worker who does not, notably a COORDINATOR who reads
   * chat and dispatches all day, was reaped ~24h after binding no matter how
   * hard they worked. That is 7-of-8 coordinator stints ending with no #1029
   * handoff, and it is why three different reaper ceilings (24h / 27h / 43.6h)
   * were each reported and each contradicted: one regime, different tool mixes.
   *
   * This makes the touch EXPLICIT and puts it on every tool handed a live
   * session id, which is what the reaper's own docstring already claims happens
   * ("a session log / chat post touches liveness … for free").
   *
   * ## What keeps it from being a hole
   *
   * - **Ownership is re-checked, never assumed.** A user principal may only
   *   touch a session attributed to them; a pure App-key caller only its App's.
   *   Otherwise any caller could keep an arbitrary session alive by naming it.
   * - **It cannot revive the dead.** Guarded on `endedAt: null`, so a heartbeat
   *   racing `endSession` or the reaper updates zero rows rather than
   *   resurrecting a closed session — and never clears `autoExpiredAt`.
   * - **It cannot revive the lapsed either (#1543).** It touches only a session
   *   `isSessionLive` still holds for. An open session nobody drove inside its
   *   idle window is left as it is; its next tool call meets the handler's own
   *   gate instead of being silently resurrected (another driver may have
   *   bound the worker since). Same rule as the GraphQL door (#1540).
   * - **It cannot fail a tool call.** A heartbeat is bookkeeping; a caller's
   *   read must not 500 because liveness bookkeeping had a bad day.
   */
  async function heartbeatSession(sessionRef?: string | null): Promise<void> {
    // Defensive normalization: `createTestableMcpServer` bypasses zod, so a
    // non-string here would throw out of `.trim()` and fail the whole tool call
    // — the one thing this function promises never to do (PR #1082 review,
    // Copilot). Same reason the handlers re-validate contentScope.
    const id = typeof sessionRef === 'string' ? sessionRef.trim() : '';
    if (!id) return;
    // Scope to what the caller demonstrably owns. A pure App-key caller has no
    // userId by construction; a user principal is judged on the user (the #932
    // rule), so an impersonated support session cannot heartbeat its target.
    const owner = auth.userId
      ? { userId: auth.userId }
      : auth.appId
        ? { appId: auth.appId }
        : null;
    if (!owner || auth.impersonation) return;
    // CURRENT eligibility, not historical (PR #1082 review, Codex P1).
    // Ownership alone is a HISTORICAL fact: `Session.userId` is stamped at bind
    // and never revoked, so a user removed from the App or the org still
    // satisfies it with a perfectly valid credential. They could then keep an
    // old worker session — and the worker it holds — alive indefinitely by
    // issuing tool calls that are themselves denied, since this touch runs
    // before any of the handlers' own gates. "Revoked membership must not
    // authorize" applies to keeping something alive exactly as it applies to
    // reading it.
    try {
      // INSIDE the try (PR #1082 review, Copilot): this is a DB lookup, and it
      // sat outside while the docstring two paragraphs up promised the
      // heartbeat "cannot fail a tool call". A transient error here would have
      // broken that promise — the same claim-wider-than-the-code defect this
      // PR's own commit messages keep naming. Either step throwing means no
      // heartbeat, which is the safe direction: the session simply ages.
      if (auth.userId && !(await callerStillDrives(id))) return;
      // #1543 — keep a LIVE session alive; never revive a lapsed one. A
      // session nobody drove inside its idle window may already have been
      // bound by another driver (the bind gate is derived, #1114), so reviving
      // it here would silently put a second live session on that worker. The
      // handler then meets its own gate (SESSION_NOT_LIVE on a post), exactly
      // as the GraphQL door does since #1540.
      const row = await db.session.findFirst({
        where: { id, endedAt: null, deletedAt: null, ...owner },
        select: { type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true },
      });
      if (!row) return;
      const lastEvent = (await loadLastEventBySession(db as never, [id])).get(id);
      if (!isSessionLive(row, lastEvent, new Date())) return;
      const now = new Date();
      await db.session.updateMany({
        where: { id, endedAt: null, deletedAt: null, ...owner, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        data: { updatedAt: now },
      });
    } catch (err) {
      // Deliberately swallowed — see the docstring. Logged, not raised.
      console.warn('[heartbeatSession] touch failed:', err);
    }
  }

  /**
   * #2493 (cor:dmo:050:11): the explicit `session` argument of a recovery read, as the session the caller is acting as.
   * A reconnecting principal carries no `auth.sessionId`, yet its open session finishes under the agent and role it was
   * bound with, so the argument selects that placement. It is never trusted as a bare id: it must pass
   * `validateSessionBinding` (the one check behind X-Amalit-Session and the connection binding) and, as a user, the
   * caller must still be entitled to drive it, as the heartbeat above requires. Anything else is no session.
   */
  async function explicitActingSessionId(sessionRef?: string | null): Promise<string | undefined> {
    const id = typeof sessionRef === 'string' ? sessionRef.trim() : '';
    if (!id) return undefined;
    try {
      // The ONE binding check (#934): open, not hard-expired, not dormant, the caller's own, never under impersonation.
      const bound = await validateSessionBinding(db, auth, id);
      if (!bound) return undefined;
      if (auth.userId && !(await callerStillDrives(id))) return undefined;
      return bound.sessionId;
    } catch {
      // Unrecoverable here: serve the live row, the same answer as no session.
      return undefined;
    }
  }

  /**
   * Is this user-principal caller STILL entitled to drive this session?
   *
   * Shares its predicate with `adoptAppFromSession` deliberately: that function
   * already establishes "this session is mine and its App still admits me", and
   * two copies of that question would drift — which is how a revoked member ends
   * up refused on one surface and served on another (the `effectiveAccess` tell,
   * #362). This one answers the question WITHOUT pinning the App, because a
   * heartbeat must not silently re-scope a caller who passed `app` explicitly.
   *
   * A session with `appId: null` is a self-attributed user-credential coding
   * session (#934) — there is no App to be a member of, so ownership is the
   * whole gate and there is nothing further to revoke.
   */
  async function callerStillDrives(sessionId: string): Promise<boolean> {
    if (!auth.userId) return false;
    const session = await db.session.findUnique({
      where: { id: sessionId },
      select: { appId: true, userId: true },
    });
    if (!session || session.userId !== auth.userId) return false;
    if (!session.appId) return true;
    const app = await db.app.findFirst({
      where: { id: session.appId, deletedAt: null, uninstalledAt: null },
      select: { id: true, organizationId: true, ownerUserId: true },
    });
    if (!app) return false;
    return isAppParticipant(
      {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId,
        workerCredential: auth.workerCredential,
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      } satisfies Context,
      app,
    );
  }

  async function adoptAppFromSession(sessionRef?: string | null): Promise<boolean> {
    if (!auth.userId || !sessionRef) return false;

    const session = await db.session.findUnique({
      where: { id: sessionRef.trim() },
      select: { appId: true, userId: true },
    });
    if (!session?.appId || session.userId !== auth.userId) return false;

    // NO early return for "the pin already matches the session" (PR #1051
    // review, Codex P2). It was a harmless short-circuit while this function
    // returned void; the moment it reports whether scope is ESTABLISHED, that
    // shortcut asserts something it never checked. A long-lived connection
    // pinned to App A whose caller has since lost membership — or whose App was
    // uninstalled — would report success on the strength of the stale pin
    // alone, skipping both checks below, suppressing the worker-derived
    // fallback, and running the query against an App the caller may no longer
    // read. "Revoked membership must not authorize" is the invariant, and a
    // matching pin is not evidence of anything.
    //
    // The cost is two queries on the common single-App path. The saving they
    // replace was a log line.
    const app = await db.app.findFirst({
      where: { id: session.appId, deletedAt: null, uninstalledAt: null },
      select: { id: true, organizationId: true, ownerUserId: true },
    });
    if (!app) return false;

    // The participant check runs against the caller as they are NOW, with no
    // App selection in hand — which is the state this function exists to
    // repair, and exactly the shape isAppParticipant judges (the USER branch).
    const participates = await isAppParticipant(
      {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId,
        workerCredential: auth.workerCredential,
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      } satisfies Context,
      app,
    );
    if (!participates) return false;

    // Only pin when it actually changes — no log line implying a switch that
    // did not happen. Success is reported either way: scope is established and
    // it is the session's, now VERIFIED rather than assumed.
    if (app.id !== auth.appId) pinActiveApp(app.id, app.organizationId, 'session');
    return true;
  }

  /**
   * `adoptAppFromSession`'s sibling for a SELF-DESCRIBING worker ref (#1037,
   * extended by PR #1051 review — Codex P2).
   *
   * A worker id or `hrn:worker:…` URN names its own App, exactly as it does at
   * bind. A tool that takes one and still resolves scope from the ambient pin
   * therefore answers "No App context" for an unpinned caller, or an empty page
   * from the WRONG App for a pinned one — while advertising id/URN support.
   * That is the same defect #1037 fixed for `amalit_start_session` and
   * `amalit_get_worker`, reappearing in a tool that grew a worker argument
   * afterwards, which is precisely how a convention decays one tool at a time.
   *
   * A bare NAME is deliberately NOT adopted: a name is unique only within an
   * App, so there is nothing to derive scope FROM — it needs scope to resolve.
   * The shape test below is a FAST PATH and a statement of intent, not a
   * load-bearing guard: `resolveWorkerRef` rejects a name anyway, so removing
   * it changes no outcome (verified by mutation — it stays green). It earns its
   * place by matching the shape dispatch the resolver itself uses, so the two
   * cannot disagree about what counts as self-describing.
   *
   * Same gates as the session sibling, so this can only re-establish scope the
   * caller could have set by hand: the App must be live, and the caller must
   * still be a participant. Confined to `auth.userId` callers — an App key's
   * `appId` is a CREDENTIAL and is never re-pointed by an argument.
   */
  async function adoptAppFromWorker(workerRef?: string | null): Promise<void> {
    if (!auth.userId || !workerRef) return;
    const trimmed = workerRef.trim();
    if (!isId(trimmed) && !hasSchemePrefix(trimmed)) return;

    let workerId: string;
    try {
      ({ id: workerId } = await resolveWorkerRef(db, trimmed));
    } catch (e) {
      // NARROW (review:narrow-catch-blocks; PR #1051 review, Codex — the THIRD
      // instance of this class in one PR, and the second one I wrote while
      // fixing the first). A ref that names nothing leaves scope alone, and the
      // tool's own not-found path answers. A DATABASE failure must not be
      // reported as "no active App", which sends the caller to fix their
      // selection while the server is down.
      if (!(e instanceof WorkerNotFoundError)) throw e;
      return;
    }
    const worker = await db.worker.findUnique({
      where: { id: workerId },
      select: { appId: true },
    });
    if (!worker || worker.appId === auth.appId) return;

    const app = await db.app.findFirst({
      where: { id: worker.appId, deletedAt: null, uninstalledAt: null },
      select: { id: true, organizationId: true, ownerUserId: true },
    });
    if (!app) return;

    const participates = await isAppParticipant(
      {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId,
        workerCredential: auth.workerCredential,
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      } satisfies Context,
      app,
    );
    if (!participates) return;

    pinActiveApp(app.id, app.organizationId, 'session');
  }

  registerSearchTool(server, { auth, searchScope: mcpSearchScope }); // #46 slice 3

  // core's tools register through its manifest, each group where the pinned tool list has it (#7499).
  const coreTools = moduleManifests.core.mcpTools;
  const coreMcpHost = {
    server,
    auth,
    searchScope: mcpSearchScope,
    // Read when a tool runs, never here: both are declared further down.
    eventCodeEntry: (rawUrn: string) => resolveEventCodeEntryRef(rawUrn),
    bootPromptLint: async (node: { id: string; role: string | null }) =>
      !isBootPromptRole(node.role) ? '' : renderLintWarnings(await lintWarningPageForNodeId(scopeCtx(), node.id)),
    writeLint: async (node: string | { memoryId: string; loc: string }) => renderLintWarnings(await lintWarningPageForNodeId(scopeCtx(), node)),
    sessionBinding: (sessionId: string) => validateSessionBinding(db, auth, sessionId),
    // #7499 PR 4: who holds a memory key, and the named session that holds one, are the connection's. keyHolderOf is
    // declared further down: read when a tool runs.
    keyHolderOf: (toolName: string) => keyHolderOf(toolName),
    holdKeyOnNamedSession,
    namedSessionRefusal,
  };

  coreTools.memories(coreMcpHost); // amalit_list_memories (#7499)

  // #46 slice 1: every field here is a `const` of this function (or its parameter, never reassigned: `auth` is mutated in place by
  // `pinActiveApp`, which the tools see by reference), so passing them by value cannot go stale. State that IS reassigned
  // (`activeMemoryUrn`, `activeOrgId`, `activeScopeId`, `engagedWithNewSurface`) reaches the tools only through accessors.
  const selectionBase = { auth, getSessionId, namedSessionId, clientKey, requestOnlyNote, persistNamed };
  registerActiveMemoryTool(server, { ...selectionBase, setActiveMemoryUrn: (urn) => { activeMemoryUrn = urn; } }); // #46 slice 1

  coreTools.createMemory(coreMcpHost); // amalit_create_memory (#7499)

  registerCreateAppMemoryTool(server, { auth }); // #46 slice 3

  coreTools.contentValidation(coreMcpHost); // amalit_record_content_validation (#7499)

  // ── amalit_server_info ────────────────────────────────────────────────────────
  //
  registerServerAppOrgTools(server, {
    ...selectionBase,
    isReconnect,
    currentActiveOrg,
    renderMemberOrgs,
    pinActiveApp,
    setActiveOrgId: (id) => { activeOrgId = id; },
    markEngaged: () => { engagedWithNewSurface = true; },
  }); // #46 slice 1

  coreTools.comments(coreMcpHost);
  registerQuestionTools(server, { db, auth }); // #4430: Questions S6
  coreTools.assetPublicLink(coreMcpHost);
  registerAutomationTeamSnapshotGrantTools(server, { db, auth });

  coreTools.signing(coreMcpHost);

  // ── #1705 — agent tasks (cor:agt:050): thin over the GraphQL agent-task resolvers ──
  registerAgentTaskTools(server, { db, auth });
  registerTickerTools(server, { db, auth });
  registerStopSignalTools(server, { db, auth });
  registerWebPollTools(server, { db, auth });
  // #3711 — a person who manages an App asks for a grant (ruling 0255 item 21); never as a worker.
  registerGrantTools(server, { db, auth });
  // #6405 — a worker records that it is about to use a harness-enforced grant (cor:acl:140:03, the use-recording door).
  registerGrantUseTools(server, { db, auth });
  registerSecretTools(server, { db, auth });
  registerAutomationPinTools(server, { db, auth });
  // #1892 — an Agent's task and process lists (cor:dmo:050:15, :16).
  registerAgentDefinitionTools(server, { db, auth });

  const scopeCtx = (): Context => mcpScopeCtx(auth);

  const recoveryCtx = (): Context => mcpRecoveryCtx(auth);
  coreTools.recovery(coreMcpHost);

  coreTools.scopes(coreMcpHost);
  coreTools.matchPaths(coreMcpHost);

  registerChannelTools(server, { auth, scopeCtx, scopeErrorResult }); // #46 seam B

  registerChatRegisterTools(server, { auth, scopeCtx, scopeErrorResult }); // #46 seam B

  registerActiveScopeTool(server, {
    ...selectionBase,
    scopeCtx,
    mcpSearchScope,
    setActiveScopeId: (id) => { activeScopeId = id; },
  }); // #46 slice 1

  coreTools.parentNode(coreMcpHost); // amalit_create_parent_node (#7499)

  // amalit_find_nodes, amalit_get_node, amalit_get_nodes, amalit_get_next_node, amalit_list_nodes (#7499).
  coreTools.nodeReads(coreMcpHost);

  /**
   * #2610 / #3669 — resolve `hrn:eventcode:<root>:<agent-slug>:<code>` to its register
   * entry: the SAME steps as resolveUrn's eventcode kind (platform's resolvers.urnKinds.ts),
   * with this surface's gate spellings. The root + slug name the ONE Agent whose
   * system memory holds the entry at `register:<code>` — no nearest-first chain
   * fallthrough (a child's override entry addresses under its own slug). The
   * `agent` arm's gate verbatim (PUBLIC resolves for anyone, #551; otherwise
   * owner-or-org-member), then the system memory's read gate, then the entry
   * through resolveNodeRefForAuth so the live lookup, the rename alias heal
   * (cor:urn:030:01) and ambiguity concealment are the SAME implementation the
   * node form below uses. Returns null for EVERY refusal — other tenant,
   * unreadable memory, unknown agent, missing or malformed code — the arm's
   * uniform-refusal rule, worn here as the same single not-found message the
   * node form serves. A globally-ambiguous historical entry address stays a
   * LOUD refusal (AmbiguousLegacyUrnError escapes), exactly as in the arm.
   * An operational fault in either lookup is not a refusal and propagates to
   * the tool's error boundary as the generic internal-fault envelope (#2975,
   * cor:api:260:01); an ambiguous AGENT alias stays the uniform refusal.
   *
   * `agentGate: false` (#2718, Vera's ruling (a), cor:agt:110:04) drops the
   * `agent` arm's gate and keeps only the memory gates: the RUN surface applies
   * the node-URN spelling's gate (`loadNodeForRun` -> `canReadMemory`), so a
   * participant who reads the entry's memory runs it under either address. The
   * default (true) is the READ surface's, unchanged.
   */
  const resolveEventCodeEntryRef = async (
    rawUrn: string,
    opts: { agentGate?: boolean } = {},
  ): Promise<{ id: string; memoryId: string; loc: string } | null> => {
    let agentId: string;
    let code: string;
    try {
      const parsed = parseUrnV2(rawUrn); // fixed 'eventcode' arity: [agent-slug, code]
      [code] = parsed.segments.slice(1);
      ({ id: agentId } = await resolveAgentRef(
        db,
        composeUrnV2('agent', parsed.root, parsed.segments[0]!),
      ));
    } catch (error) {
      // Malformed leaf (charset/length/arity) or an unknown/renamed-away agent
      // — both name nothing (the arm's uniform refusal). A fault is not an
      // absence and propagates (#2975, cor:api:260:01); an ambiguous agent
      // alias stays concealed here, as in resolveUrn's arm (gate ruling (a)).
      if (!refNamesNothing(error, { ambiguousNamesNothing: true })) throw error;
      return null;
    }
    const agent = await db.agent.findUnique({
      where: { id: agentId },
      select: { organizationId: true, visibility: true, ownerUserId: true, systemMemoryId: true },
    });
    if (!agent?.systemMemoryId) return null;
    // D-1 (Rico §10 delta): carry impersonation into the gate — scopeCtx()
    // alone omits it, so an impersonated session's org-membership check would
    // admit what the GraphQL arm (ctx.impersonation-aware) refuses.
    // recoveryCtx() is the established shape for this.
    if (
      opts.agentGate !== false &&
      agent.visibility !== 'PUBLIC' &&
      !(await isOwnerOrOrgMember({ ...scopeCtx(), impersonation: auth.impersonation ?? undefined }, agent))
    ) {
      return null;
    }
    if (!(await canReadMemory(db, auth, agent.systemMemoryId, EXPLICIT_REF))) return null;
    // The DB read sits outside the catch below: a database fault is not an
    // absence and must surface as a fault (cor:api:140:03), on the read and run
    // surfaces alike (#2718 review).
    const systemMemoryUrn = await loadMemoryUrn(agent.systemMemoryId);
    let entryId: string;
    try {
      ({ id: entryId } = await resolveNodeRefForAuth(
        emitNodeUrnV2(systemMemoryUrn, `register:${code}`),
        auth,
      ));
    } catch (error) {
      if (error instanceof AmbiguousLegacyUrnError) throw error;
      // #2975: a fault in the entry lookup is not an absence (cor:api:260:01).
      if (!refNamesNothing(error)) throw error;
      return null;
    }
    const entry = await db.node.findFirst({
      where: { id: entryId, deletedAt: null },
      select: { id: true, memoryId: true, loc: true },
    });
    if (!entry) return null;
    // The content gate on the memory the entry ACTUALLY lives in — an alias
    // heal can cross memories (PR #2711 §10, P3-2): the caller reads where it
    // lives, not the system memory the ref started from.
    if (!(await canReadMemory(db, auth, entry.memoryId, EXPLICIT_REF))) return null;
    return entry;
  };

  // ── amalit_unlock_memory / amalit_lock_memory (spec 041 PR-2, closes #206) ──

  /**
   * #6233 (cor:sec:040:04): who holds an unlocked memory's key. Sessionful serving holds it under the transport
   * (`mcp:<transport id>`, dropped on transport close) until T7 (#5472) removes that path. Sessionless serving has no
   * transport to hold it, so it holds it under the session the request NAMED (the `session` argument or the
   * X-Amalit-Session header, validated by the request layer's shared gate before the tool runs) by its record id, which
   * every session-end path already evicts by. With no session named there is nothing that can end the holding, so the
   * answer is a typed refusal, never a key held for no one.
   */
  const keyHolderOf = (toolName: string): MemoryKeyHolder | { refusal: ReturnType<typeof refusalResult> | ReturnType<typeof textResult> } => {
    if (sessionless) {
      if (namedSessionId) return { kind: 'named', holder: namedSessionId };
      return {
        refusal: refusalResult(
          `[session_required] ${toolName}: on this server a memory key is held under a named session, and this call names ` +
            'none. Pass session: "<your session id or handle>" (amalit_whoami lists them; amalit_start_session opens one), or ' +
            'the X-Amalit-Session header. Nothing was unlocked or locked.',
        ),
      };
    }
    const sid = getSessionId();
    if (!sid) return { refusal: textResult('No active MCP session.') };
    return { kind: 'transport', holder: `mcp:${sid}` };
  };

  coreTools.memoryKeys(coreMcpHost); // amalit_unlock_memory, amalit_lock_memory (#7499)

  // amalit_create_node, amalit_update_node, amalit_create_task, amalit_update_task, amalit_create_review,
  // amalit_update_review (#7499).
  coreTools.nodeWrites(coreMcpHost);

  /** The GraphQL context for a delegated door call — same shape as chatCtx below. */
  const doorCtx = (canReplay?: Context['governedCanReplay']): Context => mcpDoorCtx(auth, canReplay);

  // ── the modules' MCP tools (#6896) ────────────────────────────────────
  //
  // A module whose tools stand together states one function, called here, where specs' `amalit_retire_spec` (#3429) has
  // always been registered: the tool-surface golden compares names in order. A module whose tools do not stand together
  // states named groups instead (core, #7499), each called where it stands.
  moduleManifests.specs.mcpTools({ server, doorCtx });

  coreTools.nodeData(coreMcpHost); // amalit_update_node_data (#7499)

  coreTools.objects(coreMcpHost);

  coreTools.bulkWrites(coreMcpHost); // amalit_replace_text, amalit_update_nodes (#7499)

  coreTools.edges(coreMcpHost);

  coreTools.deleteAndMove(coreMcpHost); // amalit_delete_node, amalit_move_node (#7499)

  // chatCtx is defined further down this function: handed over as a call, resolved when a tool runs.
  registerRunTools(server, { auth, sessionless, isReconnect, getActiveMemoryUrn: () => activeMemoryUrn, scopeCtx, chatCtx: () => chatCtx(), EVENT_CODE_REF_RE, RETIRED_ACTION_REF_RE, resolveEventCodeEntryRef });


  /**
   * Everything a worker bind does after the session exists, shared by amalit_start_session and #1956's
   * amalit_resume_session so a resumed binding is pinned, remembered and briefed exactly like a started one:
   * pin the session's App, remember the binding on this connection, and render the briefing and handoff.
   * Returns the receipt suffix. Never throws: the session is already bound, and its id is what the caller cannot
   * recover on its own.
   */
  async function bindReceipt(
    session: { id: string; appId: string | null; workerId: string | null; agentId: string | null; llmModel?: string | null },
    mcpCtx: Context,
  ): Promise<string> {
    // #1005: pin the session's App as this MCP session's active App.
    //
    // The App is settled the moment the session exists — `startSession`
    // stamps `appId` from the worker's casting when it had no App context,
    // and from the caller's scope otherwise — so every App-scoped tool
    // afterwards has an unambiguous answer. Before this, a multi-App user
    // following the documented path (start_session with workerRef → team
    // chat read/post → record_work) had to have called
    // `amalit_set_active_app` first, and the failure for not doing so was
    // DEFERRED: it surfaced on whichever later call happened to need App
    // scope, reading as a client limitation rather than a missed step.
    //
    // Gated on `auth.userId`: an App-key caller's App identity comes from
    // its credential and must never be re-pointed by a session argument.
    // A no-op when it already matches, which is the single-App case.
    //
    // BEST-EFFORT (PR #1007 review, Codex P1): this read runs AFTER
    // startSession has committed, so a transient failure here must never be
    // reported as a failed start. Falling through to the outer catch would
    // return "Error: …" and withhold the session id — and the client's
    // retry would then hit WORKER_TAKEN for the very session it was told
    // had failed, unable to either continue or end it. Same reasoning, and
    // the same remedy, as the briefing block below (PR #996 review). A
    // missed pin costs one amalit_set_active_app; a withheld id is
    // unrecoverable.
    if (auth.userId && session.appId && session.appId !== auth.appId) {
      try {
        const boundApp = await db.app.findUnique({
          where: { id: session.appId },
          select: { id: true, organizationId: true },
        });
        if (boundApp) pinActiveApp(boundApp.id, boundApp.organizationId, 'worker_bind');
      } catch {
        // Swallowed deliberately — the session IS started and bound.
      }
    }

    // DAC: bind this MCP connection to the new session, so every later
    // write on it is attributed to its Worker / Agent (#1610). Only a
    // session with someone behind it; plain sessions attribute nothing.
    //
    // #1701: the binding is APPENDED to the connection's list, never
    // swapped in for the previous one — a host may be multiplexing
    // several chat sessions over this one connection, and the previous
    // binder may be another of them, still at work. When that leaves the
    // connection bound to more than one actor, the receipt says so, since
    // it is the one moment the caller is certain to read.
    //
    // A PLAIN session (no worker, no agent) is appended too, as a binding
    // whose actor is nobody (#1702 QA, Cody P2). It used to REPLACE the
    // connection's bindings (#1665 review), which on a shared connection
    // let one chat session silently strip every other chat session's
    // worker: their unnamed writes then landed as the human alone. A
    // plain start does still stop a previous worker's credit, as #1665
    // wanted, but by making the connection ambiguous, so the next
    // unnamed write is refused rather than quietly re-attributed.
    let sharedConnectionNote = '';
    {
      const sid = getSessionId();
      if (sid) {
        rememberConnectionBinding(sid, session.id, { workerId: session.workerId ?? null, agentId: session.agentId ?? null });
        sharedConnectionNote = await sharedConnectionWarning(sid, session.id);
      }
    }

    // #990: when a worker is bound, ALWAYS return its resolved boot
    // briefing. Binding IS briefing — an MCP host has no discovery surface
    // to go looking for the prompt afterwards, and nothing routes it to one
    // (amalit_server_info returns deployment identity only). Returning it
    // live also removes the reason to publish briefing NODES into the Team
    // Agent's memory (hadron-cli#443): those are copies of the briefing
    // that nothing recomputes, so they go stale silently the moment a role
    // agent's prompt changes.
    //
    // Resolved through the SAME field resolver GraphQL serves
    // (Worker.prompt), so the two surfaces cannot drift — and that resolver
    // self-guards behind the worker read gate, so this cannot widen access.
    //
    // SELF-CONTAINED failure handling (PR #996 review, Codex P2): these are
    // reads that run AFTER startSession has already committed the session,
    // so a transient failure here must never be reported as a failed start.
    // It used to fall through to the outer catch, which returned "Error: …"
    // and withheld the id — and the client's retry would then hit
    // WORKER_TAKEN for the very session it was told had failed, unable to
    // either continue or end it. The session id is the thing the caller
    // cannot recover on its own; the briefing it can ask for again.
    let workerLine = '';
    if (session.workerId) {
      try {
        const worker = await db.worker.findUnique({ where: { id: session.workerId } });
        // #1090: the composition itself carries the freshness facts, so
        // the stamps describe the text printed below (one agent read — no
        // parallel lookup that could race a template edit).
        const briefing = worker
          ? await composeWorkerPrompt({ ...mcpCtx, sessionId: session.id }, worker, { llmModel: session.llmModel }) // the session being returned, so its record (not the current approval) is read
          : { text: null as string | null, renderedAt: null as Date | null, roleAgentUpdatedAt: null as Date | null };
        const prompt = briefing.text;
        // #1029: the previous stint's handoff, delivered with the briefing
        // rather than left to be discovered. A fresh session does not know
        // there is anything to look for, so a design that requires it to go
        // looking fails — binding is briefing, so binding is handoff. The
        // session just created is still open and so is never its own
        // "previous" (Worker.continuity keys on ENDED sessions).
        const continuity = worker
          ? await resolvers.Worker.continuity(worker, {}, mcpCtx)
          : null;
        // #1026 — the bind is where a worker FIRST needs its own identity,
        // and it printed neither the URN nor a link. #1008 asks every
        // worker to sign what it publishes with a hyperlinked URN, so the
        // briefing had to send it to amalit_get_worker for a string the
        // bind already had in hand. Emitting both here removes that round
        // trip at exactly the moment the need arises, and removes the
        // reason the prompts carve out an exception to "never hand-build a
        // portal link".
        const boundUrn = worker
          ? ((await resolvers.Worker.urn(worker, {}, mcpCtx)) as string | null)
          : null;
        const boundUrl = workerPortalUrl(boundUrn);
        workerLine =
          `\nWorking as ${worker?.name ?? 'worker'} (worker id: ${session.workerId}).` +
          (boundUrn ? `\n${boundUrn}` : '') +
          (boundUrl ? `\nURL: ${boundUrl}` : '') +
          // A worker with no servable prompt has no briefing — say so, rather
          // than emitting a bare heading.
          (prompt
            ? `\n\nBoot briefing — adopt this for the rest of the session:` +
              `\nrendered at: ${briefing.renderedAt!.toISOString()}` +
              `\nrole Agent updated at: ${briefing.roleAgentUpdatedAt ? briefing.roleAgentUpdatedAt.toISOString() : 'not recorded'} (generic Agent row update)` +
              `\n\n${prompt}`
            : '\n\n(No boot briefing: no boot prompt is served to this worker.)') +
          renderWorkerContinuity(continuity as RenderableContinuity | null);
      } catch {
        workerLine =
          `\nWorking as worker (worker id: ${session.workerId}).` +
          '\n\n(The boot briefing could not be rendered just now — the session IS started and bound. Retry with amalit_get_node on the role agent, or start again after ending this session; do NOT retry amalit_start_session, which would refuse WORKER_TAKEN.)';
      }
    }
    // #7430: an Agent with no worker. The same rule for a failure as above: the session is bound, so its id is returned.
    if (!session.workerId && session.agentId) {
      try {
        const { agent, text } = await readAgentBindBriefing(mcpCtx, {
          agentId: session.agentId, appId: session.appId, llmModel: session.llmModel ?? null, ref: session.agentId,
        });
        const urn = safeEntityUrnV2('agent', agent.urn);
        const url = portalUrlForUrn(urn);
        workerLine =
          `\nWorking as Agent ${oneLineText(agent.name)}, with no worker.\n${urn}` +
          (url ? `\nURL: ${url}` : '') +
          `\nIts tasks: amalit_agent_tasks(agentRef: "${urn}"). Its processes: amalit_agent_processes(agentRef: "${urn}").` +
          `\n\nBoot prompt — adopt this for the rest of the session:\n\n${text}`;
      } catch {
        workerLine =
          `\nWorking as an Agent, with no worker (agent id: ${session.agentId}).` +
          '\n\n(The boot prompt could not be rendered just now — the session IS started and bound. Read it with ' +
          `amalit_agent_boot_prompt(agentRef: "${session.agentId}"). Its tasks: amalit_agent_tasks. Its processes: amalit_agent_processes.)`;
      }
    }
    // #1599: the session argument is never the adjacent worker identity.
    const sessionLabel = session.workerId ? 'Worker session id' : 'Session id';
    return `${sharedConnectionNote}\n${sessionLabel}: ${session.id} (pass as \`session\` on a write to attribute it)${workerLine}`;
  }

  registerStartSessionTool(server, { auth, requireAppScope, adoptAppFromSession, namedSessionId, restoreSelectedApp, bindReceipt }); // #46 slice 2

  registerResumeAndCastTools(server, { auth, bindReceipt, heartbeatSession, adoptAppFromSession, requireAppScope }); // #46 slice 4

  registerEndSessionTool(server, { auth, requireAppScope, adoptAppFromSession }); // #46 slice 2

  registerWhoamiTool(server, { ...selectionBase, getActiveMemoryUrn: () => activeMemoryUrn, scopeCtx }); // #46 slice 1

  // ── Channel-addressed chat ────────────────────────────────────────────────────

  const chatCtx = (): Context => ({
    db,
    clientId: auth.clientId ?? undefined,
    userId: auth.userId ?? undefined,
    workerCredential: auth.workerCredential,
    apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
    appId: auth.appId ?? undefined,
    ...mcpContextSessionFields(auth),
    roles: auth.roles as Context['roles'],
    organizationId: auth.organizationId ?? undefined,
  });

  registerTeamChatTools(server, { auth, getSessionId, chatCtx, heartbeatSession, adoptAppFromSession, adoptAppFromWorker, requireAppScope }); // #46 slice 4
  registerWorkerRosterTools(server, { auth, heartbeatSession, adoptAppFromSession, requireAppScope, explicitActingSessionId }); // #46 slice 4
  registerWorkRecordTools(server, { auth, heartbeatSession, adoptAppFromSession, adoptAppFromWorker, requireAppScope }); // #46 slice 4

  coreTools.validation(coreMcpHost);
  registerSyncGraphTool(server, { auth, scopeCtx });

  return server;
}

// #46 seam C: the transport and session registry lives in transportRegistry.ts; it builds each session's tool surface
// with this module's createMcpServerInstance, handed over here at load.
registerMcpServerFactory(createMcpServerInstance);

