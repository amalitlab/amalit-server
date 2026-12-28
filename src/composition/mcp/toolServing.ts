/**
 * The tool-serving layer of an MCP server, moved out of `createMcpServerInstance` (`./server.ts`) unchanged so the memory-only
 * server's `/mcp` serves tool calls through the same code (hadron-server#6899, pull request 5; cor:api:260:01): the answer to
 * a former tool name (#4534), the call deadline and in-flight slot of a sessionless call (#6356), the request line's work
 * names and outcomes (#7097), and the use records of the refusals the SDK makes before any handler (#5814, #6858).
 *
 * Three things belong to modules above `core` and are handed in, never imported: the host key's refusal and its use record
 * (`team`'s), and the App behind the caller (for the one line a former name writes). A server with no App keys hands in
 * nothing to do.
 *
 * The SDK's methods are patched through casts and checked here, so a rename fails at once, loudly.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import { log } from '../../shared/lib/log/index.js';
import { currentToolName, listedAnswer } from '../../shared/mcp/renamedToolNames.js';
import { nameWork, runInChildWorkScope, setWorkOutcome } from '../../shared/lib/telemetry/workScope.js';
import { jsonRpcErrorOutcome, noteJsonRpcSent, noteToolCallReached, observeTransportSends, toolResultOutcome } from './requestWorkName.js';
import { runInFlightCall, type InFlightSlot } from './sessionlessInFlight.js';

/** What the server that installs this layer says about its caller. */
export interface ToolServingHooks {
  /** The request's in-flight slots (sessionless serving only): each call runs under one, and under the call deadline. */
  readonly inFlight?: InFlightSlot;
  /** The host key's refusal of a call (cor:agt:070:04): in front of every call and of a malformed one. Does nothing for a caller with no host key. */
  readonly refuseHostKey: () => Promise<void>;
  /** The use record of a call the SDK refused before any handler (#5814). Does nothing for a caller with no App key. */
  readonly recordInvalidParams: () => Promise<void>;
  /** The App behind the caller, or null; named on the one line a former tool name writes (#8355). */
  readonly appId: () => string | null;
}

/** Installs the layer on `server`, after every tool is registered or before: it wraps the SDK's two tool handlers. */
export function installToolServing(server: McpServer, hooks: ToolServingHooks): void {
  const INVALID_PARAMS_CODE = -32602; // JSON-RPC invalid params (the SDK's ProtocolErrorCode.InvalidParams)
  const refusedBeforeAnyHandler = hooks.recordInvalidParams;
  const sdk = server as unknown as { validateToolInput?: (tool: unknown, args: unknown, name: string) => Promise<unknown> };
  if (typeof sdk.validateToolInput !== 'function') throw new Error('#5814: the MCP SDK no longer has validateToolInput; the invalid-arguments use record must be re-pointed');
  const validate = sdk.validateToolInput.bind(sdk);
  sdk.validateToolInput = async (tool, args, name) => {
    try {
      return await validate(tool, args, name);
    } catch (e) {
      await refusedBeforeAnyHandler();
      throw e;
    }
  };
  // The SDK installed its `tools/call` handler when the server was built (capabilities.tools), before any patch could see it:
  // wrap setRequestHandler, then ask the SDK to install its handlers again so the wrapped one is the one that serves.
  const mcp = server as unknown as { server: { setRequestHandler: (method: string, handler: (request: unknown, ctx: unknown) => Promise<unknown>) => unknown; removeRequestHandler?: (method: string) => void }; _toolHandlersInitialized?: boolean; setToolRequestHandlers?: () => void };
  if (typeof mcp.setToolRequestHandlers !== 'function' || typeof mcp.server?.setRequestHandler !== 'function' || typeof mcp.server.removeRequestHandler !== 'function') throw new Error('#5814: the MCP SDK no longer exposes setToolRequestHandlers; the unknown-tool use record must be re-pointed');
  const setHandler = mcp.server.setRequestHandler.bind(mcp.server);
  // #6858 F1: the SDK checks a `tools/call` envelope (a missing `params` or `name`, a `name` that is no string, `arguments`
  // that are no object) in the wrapper it puts around every registered handler, before `serveCallByName` runs. A host key's
  // malformed call must still get the typed refusal and its one use row (cor:agt:070:07: calls the platform refuses), so the
  // guard below sits in front of that wrapper. A call that reaches `serveCallByName` is refused there, once; the guard acts
  // only when the SDK threw before that (an envelope it would not take). Plain App keys and user keys keep the SDK's `-32602`.
  const callIdOf = (ctx: unknown) => (ctx as { mcpReq?: { id?: unknown } } | null)?.mcpReq?.id;
  const reachedCallIds = new Set<unknown>();
  const sdkServer = mcp.server as unknown as { _wrapHandler?: (method: string, handler: (request: unknown, ctx: unknown) => Promise<unknown>) => (request: unknown, ctx: unknown) => Promise<unknown> };
  if (typeof sdkServer._wrapHandler !== 'function') throw new Error('#6858: the MCP SDK no longer has _wrapHandler; the host-key refusal of a malformed tools/call must be re-pointed');
  const sdkWrap = sdkServer._wrapHandler.bind(sdkServer);
  sdkServer._wrapHandler = (method, handler) => {
    const wrapped = sdkWrap(method, handler);
    if (method !== 'tools/call') return wrapped;
    return async (request, ctx) => {
      const id = callIdOf(ctx);
      try {
        return await wrapped(request, ctx);
      } catch (e) {
        if (!reachedCallIds.has(id)) await hooks.refuseHostKey();
        throw e;
      } finally {
        reachedCallIds.delete(id);
      }
    };
  };
  const serveCall = async (handler: (request: unknown, ctx: unknown) => Promise<unknown>, request: unknown, ctx: unknown) => {
    // #6716 (cor:agt:070:04, QMV = A): a key that holds or ever held host:operate gets no MCP tool. Here, in front of the
    // SDK's own handler, so bad arguments, an unknown or disabled tool and every tool registered later get the same typed
    // refusal and one use row. The check is fresh because `refuseHostKeyOnMcp` reads the key's scopes from the database on
    // every call (not from `auth`), so a scope granted on an open connection refuses its next call. tools/list is not wrapped.
    await hooks.refuseHostKey();
    try {
      return await handler(request, ctx);
    } catch (e) {
      // Only a thrown protocol error reaches here (the SDK answers handler faults as results): an unknown or disabled tool.
      // A URL-elicitation request is no refusal.
      if ((e as { code?: unknown } | null)?.code === INVALID_PARAMS_CODE) await refusedBeforeAnyHandler();
      throw e;
    }
  };
  // #6356: on the sessionless path each call runs under its own in-flight slot and the call deadline, outside every
  // other wrapper, so the deadline bounds the whole call and its typed refusal reaches the caller as a JSON-RPC error
  // (a throw from inside the tool's callback would become a tool result). The tool sees the combined abort signal in
  // place of the SDK's own.
  const inFlight = hooks.inFlight;
  // #7097: each call is a child work scope of its request (batch siblings run concurrently), named after the tool only
  // when it is registered, with the call's outcome; the request line is written when the response closes.
  const registeredTools = (server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools;
  if (!registeredTools || typeof registeredTools !== 'object') throw new Error('#7097: the MCP SDK no longer exposes _registeredTools; the request line cannot name tool calls');
  // #4534 step 4: the one place a call's tool name is translated. A former name becomes the current one here, in front
  // of the in-flight slot, the host-key refusal, the SDK's lookup and every gate a tool was registered with, so none of
  // them can answer the two names differently.
  const serveCallByName = (handler: (request: unknown, ctx: unknown) => Promise<unknown>) => async (sent: unknown, ctx: unknown) => runInChildWorkScope(async () => {
    const params = (sent as { params?: { name?: unknown } } | null)?.params;
    const translated = currentToolName(params?.name);
    // #7861 item 2: a tool this deployment does not serve (signing off) stays under the name the caller sent, so its
    // refusal names that name, as a switched-off tool's does; the code is the SDK's -32602 for both spellings.
    const name = typeof translated === 'string' && Object.hasOwn(registeredTools, translated) ? translated : params?.name;
    const request = name === params?.name ? sent : { ...(sent as object), params: { ...params, name } };
    // #7861 item 1: one line per call made by a former name (evidence for the alias-removal PR, which the client repos
    // shipping their rename decides, not this count: cor:api:020, QUB A). The name is one of the closed table's, never a caller's string.
    // #8355 (QZO = app, Holger 2026-12-24): the App id too, so the count says which App still calls a former name; null for a
    // principal with no App selected. Never a user id, a key id or a client name (a string the caller chose).
    if (typeof params?.name === 'string' && translated !== params.name) log.info({ event: 'mcp.former_tool_name', tool: params.name, appId: hooks.appId() });
    noteToolCallReached((ctx as { mcpReq?: { id?: unknown } } | null)?.mcpReq?.id);
    reachedCallIds.add(callIdOf(ctx));
    nameWork(typeof name === 'string' && Object.hasOwn(registeredTools, name) ? name : 'tools/call (unknown tool)', 'tools/call');
    try {
      const result = !inFlight ? await serveCall(handler, request, ctx) : await (() => {
        const mcpReq = (ctx as { mcpReq?: { signal?: AbortSignal } } | null)?.mcpReq;
        return runInFlightCall(inFlight, typeof name === 'string' ? name : '(unnamed)', mcpReq?.signal, (signal) =>
          serveCall(handler, request, mcpReq ? { ...(ctx as object), mcpReq: { ...mcpReq, signal } } : ctx));
      })();
      setWorkOutcome(toolResultOutcome(result));
      return result;
    } catch (e) {
      setWorkOutcome(jsonRpcErrorOutcome(e));
      throw e;
    }
  });
  const serveList = (handler: (request: unknown, ctx: unknown) => Promise<unknown>) => async (request: unknown, ctx: unknown) => {
    return listedAnswer(await handler(request, ctx));
  };
  mcp.server.setRequestHandler = (method, handler) =>
    setHandler(method, method === 'tools/call' ? serveCallByName(handler) : method === 'tools/list' ? serveList(handler) : handler);
  // #7097: every answer goes out through the transport's `send`, refusals the SDK makes before any handler included;
  // each is noted (its error code only) for the request line. Wrapped at connect, for both serving modes.
  const protocol = mcp.server as unknown as { connect: (transport: { send: (message: unknown, options?: unknown) => Promise<void> }) => Promise<void> };
  if (typeof protocol.connect !== 'function') throw new Error('#7097: the MCP SDK no longer exposes connect; the request line cannot see refused calls');
  const connectProtocol = protocol.connect.bind(protocol);
  protocol.connect = async (transport) => {
    observeTransportSends(transport, noteJsonRpcSent);
    return connectProtocol(transport);
  };
  mcp.server.removeRequestHandler('tools/list');
  mcp.server.removeRequestHandler('tools/call');
  mcp._toolHandlersInitialized = false;
  mcp.setToolRequestHandlers();
}
