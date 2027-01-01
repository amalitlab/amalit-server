/**
 * What a request SAYS about the session it names, before any name is resolved (#5857, hadron-server#6899 PR 5). Pure: it reads
 * the header and the arguments of the request's tool calls and decides nothing, so the server that has sessions
 * (`platform/lib/mcpNamedSession.ts`) and the one that has none (`composition/memoryOnly/mcp.ts`) read a request alike.
 */
import { currentToolName } from './renamedToolNames.js';

/** Every tools/call message of a request body (one, or a batch). */
export function toolCalls(body: unknown): Array<{ params: { name?: unknown; arguments?: Record<string, unknown> } }> {
  const items = Array.isArray(body) ? body : [body];
  return items.filter(
    (m): m is { params: { name?: unknown; arguments?: Record<string, unknown> } } =>
      typeof m === 'object' && m !== null && (m as { method?: unknown }).method === 'tools/call'
      && typeof (m as { params?: unknown }).params === 'object' && (m as { params?: unknown }).params !== null,
  );
}

export function trimmedName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t.length > 0 ? t : null;
}

/** `amalit_end_session` names its session in `id` (the same table the tool gate reads: `SESSION_ARGUMENT`). */
const END_SESSION_TOOL = 'amalit_end_session';

/**
 * What a request SAYS about its session, before any name is resolved: the header, the `session` argument of each tool
 * call, how many tool calls name none, and the `id` of each `amalit_end_session` (a target, judged only for agreement).
 */
export function sessionNamesOfRequest(headerValue: string | string[] | undefined, body: unknown) {
  const header = trimmedName(Array.isArray(headerValue) ? headerValue[0] : headerValue);
  const args = new Set<string>();
  const endIds = new Set<string>();
  let unnamedCalls = 0;
  for (const call of toolCalls(body)) {
    const arg = trimmedName(call.params.arguments?.session);
    if (arg) args.add(arg);
    else unnamedCalls += 1;
    if (currentToolName(call.params.name) === END_SESSION_TOOL) {
      const id = trimmedName(call.params.arguments?.id);
      if (id) endIds.add(id);
    }
  }
  return { header, args: [...args], unnamedCalls, endIds: [...endIds] };
}

