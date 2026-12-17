import type { Request } from 'express';
import { callerKind } from '../../modules/auth/lib/callerKind.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { noteCaller } from '../../shared/lib/telemetry/workScope.js';

/**
 * hadron-server#7097 — the name of an MCP request's line when it called no tool (a tool call names its own line in the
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
