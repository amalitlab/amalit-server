/**
 * hadron-server#6899 (pull request 5; slice 35 of #6864): `/mcp` on the memory-only server, with `core`'s tools and no others.
 * Decisions D-2026-12-05-005 and -006 (one endpoint per module; an absent module is not in the list), cor:api:260:01 (the same
 * refusals and concealed errors on every surface), cor:api:010:01 (a user whose only role is BILLING does the ledger writes
 * and nothing else), cor:aut:010:01 (a session named in a request counts only when it is the caller's).
 *
 * It serves `/mcp` as the full server does with `MCP_SERVING_MODE=sessionless` (#2605): one request, one tool surface, nothing
 * held between requests. There are no sessions here, so no transport is kept, no `GET` stream is opened and a `DELETE` has
 * nothing to close; both answer 405, as sessionless serving does on the full server.
 *
 * Built from the same parts as the full server's `/mcp` (`../mcp/`), not copies of them: the credential step, the in-flight
 * bounds and the batch bound (`sessionlessServing.ts`), the SDK's stateless handler (`createSessionlessAdapter`), the tool-call
 * layer (`toolServing.ts`: former tool names, the call deadline, the request line), the error boundary of every tool
 * (`core/mcp/toolError.ts`), the `session` argument and the words of its refusal (`sessionArgument.ts`), and how a request names
 * its session (`shared/mcp/sessionNames.ts`).
 *
 * What it leaves out is what belongs to a module it does not have:
 *
 * - **The tools.** Only the groups of `core`'s manifest (`coreMcpTools`): 54 tools, 51 where `PASSKEY_SIGNING_ENABLED` is off.
 *   No tool of `platform`, `proj`, `team`, `chatbot`, `fed`, `billing`, `specs` or `tools/gh`, and none the full server registers
 *   outside `core`'s manifest (`amalit_search`, `amalit_whoami`, `amalit_server_info`, `amalit_set_active_*`,
 *   `amalit_start_session`). A call to one answers as an unknown tool does.
 * - **Sessions.** A request that names one (the `X-Hadron-Session` header, a tool's `session` argument) names none of the
 *   caller's: the binding is refused (`sessionBindingRefused`), and every call answers `[session_not_bound]` and reads and writes
 *   nothing, as the full server answers a session that is not the caller's open one.
 * - **App keys, workers, the host key.** This server has no App. A credential that resolves to one (a database a full server also
 *   uses holds Apps) is refused 401 as an unknown key, after the credential step and before any tool code, so the App-scoped
 *   answers, the host key's refusal (#5814) and the recording of an App key's use are never needed here.
 *
 * `core`'s tools take eight answers from their host (`CoreMcpHost`); this server's are in `memoryOnlyMcpHost`, each pinned by
 * `src/composition/test/memoryOnlyMcp6899.test.ts`. None of them imports a module above `core`.
 */
import type { Express, Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/server';
import { publishActor, runInChildActorScope } from '../../shared/lib/requestActor.js';
import { publishRequestCaller } from '../../modules/core/lib/auth/requestCaller.js';
import { readRenamedHeader } from '../../shared/lib/renamedRequestNames.js';
import { registerLegacyTool, type AmalitMcpServer } from '../../shared/mcp/amalitMcpServer.js';
import { sessionNamesOfRequest } from '../../shared/mcp/sessionNames.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { withMemoryAccessMemo } from '../../modules/core/lib/auth/memoryAccessMemo.js';
import { resolveSearchScope, type SearchScopeResolution } from '../../modules/core/lib/scopes.js';
import { mcpScopeCtx } from '../../modules/core/mcp/callContext.js';
import { coreMcpTools, type CoreMcpHost } from '../../modules/core/mcp/coreTools.js';
import { refusalResult, withToolErrorBoundary } from '../../modules/core/mcp/toolError.js';
import { HADRON_SERVER_VERSION } from '../mcp/deploymentInfo.js';
import {
  ACTOR_NEUTRAL_TOOLS,
  namedSessionRefusalResult,
  SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS,
  unboundSessionWriteRefusal,
  withReadSessionField,
  withSessionField,
} from '../mcp/sessionArgument.js';
import {
  admitSessionlessRequest,
  authenticateSessionlessCredential,
  createSessionlessAdapter,
  refuseSubscriptionsListen,
  respondPrepareFailure,
  respondSessionNameConflict,
} from '../mcp/sessionlessServing.js';
import { noteMcpCaller } from '../mcp/requestWorkName.js';
import type { InFlightSlot } from '../mcp/sessionlessInFlight.js';
import { mountMcpRoutes } from '../mcp/mcpRoutes.js';
import { installToolServing } from '../mcp/toolServing.js';

/** What the memory-only server settles about one request before its tool surface is built. */
export interface MemoryOnlyMcpPrincipal {
  /**
   * The caller. A request that named a session (header or argument) has `auth.sessionBindingRefused`: none is the caller's, so
   * every call is refused `[session_not_bound]` (read per call, as the full server reads its own refusal).
   */
  readonly auth: AuthContext;
  /** The request's in-flight slots (#6356), which its tool calls run under. */
  readonly inFlight?: InFlightSlot;
}

/**
 * The eight answers `core`'s tools take from their host (`CoreMcpHost`), for a server with no sessions, no boot prompts, no
 * Agents and no active selection. Read when a tool runs.
 */
export function memoryOnlyMcpHost(server: AmalitMcpServer, auth: AuthContext): CoreMcpHost {
  return {
    server,
    auth,
    /**
     * `searchScope`: the scope a call names, else null. There is no active scope, App or organization to select, so no ambient
     * rung applies (`ambient: false`): a call that names none searches what its other arguments name.
     */
    searchScope: async (scopeArg: string | undefined, hasExplicitSelector: boolean): Promise<SearchScopeResolution | null> => {
      if (!scopeArg && hasExplicitSelector) return null;
      return resolveSearchScope(mcpScopeCtx(auth), { scopeArg, appId: null, storedScopeId: null, ambient: false, activeOrg: null });
    },
    /**
     * `eventCodeEntry`: null for every refusal. An event code's register is an Agent's (`platform`'s), and this server has no
     * Agent, so no URN names an entry. `core` does not own the register it would read.
     */
    eventCodeEntry: async () => null,
    /** `bootPromptLint`, `writeLint`: there are no boot prompts (`ownedNodeFamilies` is empty), so no warning holds. */
    bootPromptLint: async () => '',
    writeLint: async () => '',
    /** `sessionBinding`: sessions are `platform`'s; none is the caller's. */
    sessionBinding: async () => null,
    /**
     * `keyHolderOf`: a memory key is held under the transport of a sessionful connection or under a named session. This server
     * serves no sessionful connection and no session is the caller's, so nothing can hold a key: the refusal, as on the full
     * server for a sessionless call that names none.
     */
    keyHolderOf: (toolName: string) => ({
      refusal: refusalResult(
        `[session_required] ${toolName}: on this server a memory key is held under a named session, and this call names ` +
          'none. Pass session: "<your session id or handle>" (amalit_whoami lists them; amalit_start_session opens one), or ' +
          'the X-Amalit-Session header. Nothing was unlocked or locked.',
      ),
    }),
    /** `holdKeyOnNamedSession`: no named session exists, so none holds a key. */
    holdKeyOnNamedSession: async () => false,
    /** `namedSessionRefusal`: the full server's wording (`../mcp/sessionArgument.ts`). */
    namedSessionRefusal: namedSessionRefusalResult,
  };
}

type ToolCallback = (args: unknown, extra: unknown) => unknown;

/**
 * Installs Amalit's positional `server.tool` on `server`: the gate every registration passes through on the full server, less
 * what belongs to a module above `core` (the host key's use record, the task warnings of `proj`, the delivery footer of `team`,
 * a worker credential's closed table). Every handler gets the error boundary, so a database fault never reaches the caller as
 * text; every call opens its own access memo; a writing tool takes the optional `session` argument and a reading tool takes it
 * on this path, as on the full server (`../mcp/sessionArgument.ts`).
 */
function installToolGate(server: AmalitMcpServer, principal: MemoryOnlyMcpPrincipal): void {
  const { auth } = principal;
  const namedSessionRefused = (): boolean => auth.sessionBindingRefused === true;
  const sdkRegisterTool = (...args: unknown[]) => registerLegacyTool(server, args);
  const registerTool = (...args: unknown[]) => {
    const cbIndex = args.length - 1;
    const toolName = args[0] as string;
    const handler = args[cbIndex] as ToolCallback;
    const guarded = withToolErrorBoundary(toolName, async (input, extra) => handler(input, extra));
    args[cbIndex] = (...callArgs: [unknown, unknown]) => withMemoryAccessMemo(() => guarded(...callArgs));
    return sdkRegisterTool(...args);
  };
  (server as unknown as { tool: (...args: unknown[]) => unknown }).tool = (...args: unknown[]) => {
    const name = args[0] as string;
    const cbIndex = args.length - 1;
    const callback = args[cbIndex] as ToolCallback;
    const shapeIndex = args.findIndex((a, i) => i > 0 && i < cbIndex && typeof a === 'object' && a !== null);
    if (shapeIndex < 0) throw new Error(`#1701: tool ${name} is gated as a writer but declares no parameter shape to carry session`);
    let shape = args[shapeIndex] as Record<string, unknown>;
    if (ACTOR_NEUTRAL_TOOLS.has(name)) {
      // A read: on the sessionless path it takes `session` (it is spent here, never seen by the tool) unless it declares one.
      const addsSession = !('session' in shape) && !SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS.has(name);
      if (addsSession) {
        shape = withReadSessionField(shape);
        args[shapeIndex] = shape;
      }
      args[cbIndex] = async (input: unknown, extra: unknown) => {
        if (namedSessionRefused()) return namedSessionRefusalResult(name);
        if (addsSession && input && typeof input === 'object') {
          const { session: _named, ...rest } = input as Record<string, unknown>;
          input = rest;
        }
        return callback(input, extra);
      };
      return registerTool(...args);
    }
    // A write: it takes the optional `session`, and a name it carries is never the caller's.
    const toolOwnsArgument = 'session' in shape;
    if (!toolOwnsArgument) args[shapeIndex] = withSessionField(shape);
    args[cbIndex] = (input: unknown, extra: unknown) =>
      runInChildActorScope(async () => {
        // A request that named a session is refused before the gate reads or writes anything (#5857).
        if (namedSessionRefused()) return namedSessionRefusalResult(name);
        // The request layer refuses every name it can read (a trimmed, non-empty one). What reaches here is a blank one, which
        // the full server's gate refuses as it refuses any name that is not an open session of the caller's. A tool that
        // declares `session` itself judges it (`sessionBinding` answers null).
        const named = (input as Record<string, unknown> | undefined)?.session;
        if (typeof named === 'string' && named.length > 0 && !toolOwnsArgument) return unboundSessionWriteRefusal(name, named);
        // The gate's own argument is spent once it is settled; a tool that declares it still receives it.
        if (!toolOwnsArgument && input && typeof input === 'object') {
          const { session: _settled, ...rest } = input as Record<string, unknown>;
          return callback(rest, extra);
        }
        return callback(input, extra);
      });
    return registerTool(...args);
  };
}

/**
 * The tool surface of one request: `core`'s groups, in the order of its manifest, and nothing else. The SDK server is built as
 * the full server's is (`createMcpServerInstance`), so the handshake and `tools/list` answer in the same shape.
 */
export function createMemoryOnlyMcpServer(principal: MemoryOnlyMcpPrincipal): McpServer {
  const server = new McpServer(
    { name: 'hadron', version: HADRON_SERVER_VERSION },
    { capabilities: { tools: {} } },
  ) as AmalitMcpServer;
  installToolGate(server, principal);
  installToolServing(server, {
    inFlight: principal.inFlight,
    // No App key reaches this server (an App's key is unknown here), so there is no host key to refuse or to record.
    refuseHostKey: async () => {},
    recordInvalidParams: async () => {},
    appId: () => null,
  });
  const host = memoryOnlyMcpHost(server, principal.auth);
  for (const group of Object.values(coreMcpTools)) group(host);
  return server;
}

const adapter = createSessionlessAdapter<MemoryOnlyMcpPrincipal>(createMemoryOnlyMcpServer);

/**
 * Whether the request names a session, and whether it names two. No session is the caller's here, so a name stands for itself:
 * the full server's check (`namedSessionOfRequest`) reduces to comparing the names the request carries.
 */
export function memoryOnlyNamedSession(headerValue: string | string[] | undefined, body: unknown): { named: boolean; conflict: boolean } {
  const { header, args, unnamedCalls, endIds } = sessionNamesOfRequest(headerValue, body);
  const names = [...new Set([...(header ? [header] : []), ...args])];
  if (names.length === 0) return { named: false, conflict: false };
  if (!header && args.length > 0 && unnamedCalls > 0) return { named: true, conflict: true };
  for (const other of [...names.slice(1), ...endIds]) if (other !== names[0]) return { named: true, conflict: true };
  return { named: true, conflict: false };
}

/**
 * The principals this server cannot serve, answered 401 as an unknown credential is (the shared step asks before it names the
 * caller or counts it). It has no App: an App is `platform`'s, and so are the App-scoped answers, the host key's refusal (#5814)
 * and the recording of an App key's use. So an App key, and a worker's session credential (which carries its App and is judged
 * against a closed table of tools by the full server), are refused. A database a full server also uses holds both.
 */
export function memoryOnlyRefuses(auth: Pick<AuthContext, 'appId' | 'appKeyId' | 'workerCredential'>): boolean {
  return Boolean(auth.appId) || Boolean(auth.appKeyId) || auth.workerCredential != null;
}

async function dispatch(req: Request, res: Response, slot: InFlightSlot | null): Promise<void> {
  // The same refusals, in the same order, as the full server's sessionless serving.
  const auth = await authenticateSessionlessCredential(req, res, slot, memoryOnlyRefuses);
  if (!auth) return;
  let principal: MemoryOnlyMcpPrincipal;
  try {
    const { named, conflict } = memoryOnlyNamedSession(readRenamedHeader(req, 'session'), req.body);
    if (conflict) {
      respondSessionNameConflict(req, res);
      return;
    }
    if (refuseSubscriptionsListen(req, res)) return;
    if (named) {
      // None of the caller's: unbind what a name could have bound, refuse the binding, act as nobody's worker.
      auth.sessionId = undefined;
      auth.sessionBindingRefused = true;
      publishActor({ workerId: null, agentId: null });
    } else {
      publishRequestCaller(auth); // #6909: the user, and the caller a held personal key may be served to
    }
    auth.requestSession = { sessionId: auth.sessionId, refused: auth.sessionBindingRefused === true };
    noteMcpCaller(auth);
    principal = { auth, inFlight: slot ?? undefined };
  } catch (error) {
    respondPrepareFailure(res, error);
    return;
  }
  // A client that left while the principal was being prepared has given its slot back.
  if (slot?.abandoned()) return;
  await adapter.serve(req, res, principal);
}

/** Serve one `/mcp` request. Every method but POST answers 405 (nothing is held for a stream or a close). */
export async function handleMemoryOnlyMcpRequest(req: Request, res: Response): Promise<void> {
  const { admitted, slot } = admitSessionlessRequest(req, res);
  if (!admitted) return;
  try { await dispatch(req, res, slot); }
  finally { slot?.releaseIfEnded(); }
}

/** Mounts `/mcp` as the full server does (`../mcp/mcpRoutes.ts`): every method is served by the one handler, which answers 405 but for POST. */
export function mountMemoryOnlyMcp(app: Express, { urnTextBudget }: { urnTextBudget: number }): void {
  mountMcpRoutes(app, { urnTextBudget, handler: () => handleMemoryOnlyMcpRequest });
}
