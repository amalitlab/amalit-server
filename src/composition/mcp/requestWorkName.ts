import type { Request } from 'express';
import { callerKind } from '../../modules/auth/lib/callerKind.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { log } from '../../shared/lib/log/index.js';
import { addRefusedChild, noteCaller, rootWorkScope, type WorkScope } from '../../shared/lib/telemetry/workScope.js';

/**
 * amalit-server#7097 — the name of an MCP request's line when it called no tool (a tool call names its own line in the
 * `tools/call` wrapper of server.ts). The JSON-RPC method only when it is one of the protocol's own methods: a client
 * chooses the method string, so anything else is `other`, and a batch is `batch`. DELETE closes a session.
 */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'initialize', 'ping', 'tools/list', 'tools/call', 'resources/list', 'resources/read', 'resources/templates/list',
  'resources/subscribe', 'resources/unsubscribe', 'prompts/list', 'prompts/get', 'completion/complete',
  'logging/setLevel', 'subscriptions/listen', 'notifications/initialized', 'notifications/cancelled',
  'notifications/progress', 'notifications/roots/list_changed',
]);

export function mcpRequestWorkName(req: Request): string {
  if (req.method === 'DELETE') return 'session/delete';
  const body: unknown = req.body;
  if (Array.isArray(body)) return 'batch';
  const method = (body as { method?: unknown } | null | undefined)?.method;
  if (typeof method !== 'string') return body && typeof body === 'object' && ('result' in body || 'error' in body) ? 'response' : 'other';
  return KNOWN_METHODS.has(method) ? method : 'other';
}

/**
 * #7097: record the caller kind and session state of an MCP request on its work scope, from the credential it
 * presented (a no-op outside a scope: GET streams have none). Called once the credential is resolved, and again once a
 * session is bound, so a request refused in between still says who it was.
 */
export function noteMcpCaller(auth: AuthContext): void {
  noteCaller(callerKind(auth), auth.sessionId ? 'bound' : auth.sessionBindingRefused ? 'refused' : 'none');
}

/**
 * #7097: the outcome of a tool call's result: `ok`, or the stable code a tool error opens with (`[session_not_bound] …`
 * or `NOT_FOUND: …`), or `TOOL_ERROR`. Only the code is taken, never the text after it.
 */
export function toolResultOutcome(result: unknown): string {
  if (!(result as { isError?: unknown } | null)?.isError) return 'ok';
  const text = (result as { content?: Array<{ type?: unknown; text?: unknown }> }).content?.[0]?.text;
  if (typeof text !== 'string') return 'TOOL_ERROR';
  const code = /^\[([a-z][a-z0-9_]{0,63})\]/.exec(text)?.[1] ?? /^([A-Z][A-Z0-9_]{0,63}):/.exec(text)?.[1];
  return code ?? 'TOOL_ERROR';
}

/** JSON-RPC error codes a `tools/call` can throw, by the name the line carries. */
const JSON_RPC_CODES: Record<number, string> = {
  [-32700]: 'PARSE_ERROR', [-32600]: 'INVALID_REQUEST', [-32601]: 'METHOD_NOT_FOUND', [-32602]: 'INVALID_PARAMS',
  [-32603]: 'INTERNAL_ERROR',
};

/** #7097: the outcome of a `tools/call` that threw: its JSON-RPC code's name, or a typed refusal's own code. */
export function jsonRpcErrorOutcome(error: unknown): string {
  const data = (error as { data?: { code?: unknown } } | null)?.data?.code;
  if (typeof data === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(data)) return data;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' && JSON_RPC_CODES[code] ? JSON_RPC_CODES[code] : 'INTERNAL_ERROR';
}

/**
 * Per request: the JSON-RPC error each answered id carried, and the ids of the tool calls that reached a handler.
 *
 * Held here, keyed by the request's root scope, and not on the {@link WorkScope}: the scope is the shared telemetry
 * type (src/shared/lib/telemetry/workScope.ts) and these two are MCP's own bookkeeping, which `finishMcpRequestWork`
 * alone reads and which must not widen what every surface's scope carries. The coupling is the root scope: a call
 * noted from a child scope lands on the root's entry (`rootWorkScope()`), and the entries go with the scope when the
 * request is collected. Both are keyed by JSON-RPC id, so two messages of one batch that share an id (a malformed
 * batch: ids are meant to be unique) are one entry: the first error answered to that id stands, and a refused
 * `tools/call` with that id gets a refused line for each message that carries it unless one of them reached a handler.
 */
const answeredErrors = new WeakMap<WorkScope, Map<string | number, string>>();
const reachedCalls = new WeakMap<WorkScope, Set<string | number>>();

const rpcId = (value: unknown): string | number | null => typeof value === 'string' || typeof value === 'number' ? value : null;

/**
 * #7097: every JSON-RPC message the server sends for a request passes here (the transport's `send`, wrapped in
 * server.ts). An error answer is recorded against its id, so a request the SDK refused before any handler ran (an
 * unknown method, a `tools/call` whose parameters fail its schema) is not logged as `ok`. Only the code is kept.
 */
export function noteJsonRpcSent(message: unknown): void {
  const error = (message as { error?: unknown } | null)?.error;
  const id = rpcId((message as { id?: unknown } | null)?.id);
  if (!error || typeof error !== 'object' || id === null) return;
  const scope = rootWorkScope();
  if (!scope) return;
  let errors = answeredErrors.get(scope);
  if (!errors) answeredErrors.set(scope, errors = new Map());
  if (!errors.has(id)) errors.set(id, jsonRpcErrorOutcome(error));
}

/** #7097: a `tools/call` with this id reached the server's handler, which gives it a line of its own. */
export function noteToolCallReached(id: unknown): void {
  const scope = rootWorkScope();
  const key = rpcId(id);
  if (!scope || key === null) return;
  let ids = reachedCalls.get(scope);
  if (!ids) reachedCalls.set(scope, ids = new Set());
  ids.add(key);
}

/**
 * #7324: say at debug that an observation was lost, so a swallowed path can be seen. The line carries the step's name
 * and nothing else: never a request argument, and never the error's message, either of which could hold a search
 * pattern (hrn:node:hadronmemory.com:specs:cor:api:090:01).
 */
function noteSwallowed(step: 'observe_send' | 'refused_lines' | 'name' | 'outcome'): void {
  try {
    log.debug({ event: 'request_line.swallowed_error', step });
  } catch { /* a failing logger loses the line only */ }
}

/** The transports already wrapped. Kept here so nothing is written onto the SDK's object but its `send`. */
const observedTransports = new WeakSet<object>();

/**
 * #7097, #7162: report every message a transport sends to `observe`, before the message goes out. The dedupe is per
 * transport, not per observer: wrapping the same transport again does nothing, even with a different observer, so a
 * message is never reported twice. An observer that throws loses the observation only: the answer goes out whatever
 * happens in it. The wrapper is a plain async function, so the caller's async context (the request's work scope) is
 * the one `observe` runs in, on a sessionful stream as on a sessionless call.
 */
export function observeTransportSends(
  transport: { send: (message: unknown, options?: unknown) => Promise<void> },
  observe: (message: unknown) => void,
): void {
  if (observedTransports.has(transport)) return;
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    try { observe(message); } catch { noteSwallowed('observe_send'); }
    return send(message, options);
  };
  observedTransports.add(transport);
}

/**
 * #7097: complete an MCP request's scope before its lines are written. A `tools/call` the SDK answered with an error
 * before any handler ran gets a line of its own, named `tools/call (refused)` (its tool name is what failed). A request
 * that called no tool is named by {@link mcpRequestWorkName} and takes the first error it was answered with.
 *
 * A refused method that rides in a batch beside a tool call writes no line of its own: only a refused `tools/call`
 * is a unit of work with a line, and the batch's lines are its tool calls'.
 *
 * Each of the three steps runs on its own (#7162), so one that fails leaves the others to run, and a failure is noted
 * at debug. What a failed step leaves: the refused lines it had not yet added are missing, and if it had added one, the
 * outcome step leaves the request's own outcome alone (the lines are then the children's). A failed naming step leaves
 * the request's name unset, which a line with no named child reports as `unresolved`.
 */
export function finishMcpRequestWork(req: Request, scope: WorkScope): void {
  const errors = answeredErrors.get(scope);
  const step = (name: Parameters<typeof noteSwallowed>[0], run: () => void) => {
    // An observation: the step is lost, the next one still runs.
    try { run(); } catch { noteSwallowed(name); }
  };
  step('refused_lines', () => {
    if (!errors || req.method !== 'POST') return;
    const reached = reachedCalls.get(scope);
    const messages: unknown[] = Array.isArray(req.body) ? req.body : [req.body];
    for (const message of messages) {
      const { method, id } = (message ?? {}) as { method?: unknown; id?: unknown };
      const key = rpcId(id);
      if (method !== 'tools/call' || key === null || reached?.has(key)) continue;
      const outcome = errors.get(key);
      if (outcome) addRefusedChild(scope, 'tools/call (refused)', 'tools/call', outcome);
    }
  });
  step('name', () => {
    if (scope.name === null) scope.name = mcpRequestWorkName(req);
  });
  step('outcome', () => {
    if (scope.children.length === 0 && errors && errors.size > 0 && (scope.outcome === null || scope.outcome === 'ok')) {
      scope.outcome = errors.values().next().value!;
    }
  });
}
