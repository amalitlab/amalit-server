/**
 * The caller-session gate's pieces that name no module: which tools are actor-neutral, the `session` argument a tool takes and
 * the two wordings a refused session gets (#1701, #5857, #7757). Moved out of `server.ts` unchanged (hadron-server#6899, pull
 * request 5) so the memory-only server's tools take and refuse a `session` argument with the full server's own words
 * (cor:api:260:01), not a copy of them. The server that has sessions decides what a name resolves to; this file decides
 * nothing about a session.
 */
import { z } from 'zod';

/** The answer to every tool call of a request that named a session that is not one of the caller's open sessions. */
export const namedSessionRefusalResult = (toolName: string) => ({
  isError: true as const,
  content: [{
    type: 'text' as const,
    text:
      `[session_not_bound] ${toolName}: the named session is not one of your open sessions (it may have ended, gone dormant, ` +
      'or belong to someone else). Nothing was read or written. amalit_whoami lists your open sessions and their handles.',
  }],
});

/** The answer to a writing call whose own `session` argument names no session that can attribute a write. */
export const unboundSessionWriteRefusal = (toolName: string, named: string) => ({
  isError: true as const,
  content: [{
    type: 'text' as const,
    text:
      `[session_not_bound] ${toolName}: session "${named}" is not one of your open sessions that can ` +
      'attribute a write (it may have ended, gone dormant, or belong to someone else). Nothing was ' +
      'written. Check amalit_whoami for your open sessions, or omit session to write as yourself on a ' +
      'connection that is not shared.',
  }],
});

// ── #1701: the caller-session gate on every writing tool ─────────────────
//
// The connection binding (DAC) credits writes to the worker a connection is
// bound to. A host that multiplexes several chat sessions over ONE
// connection breaks that silently: every chat session's writes went to
// whichever worker bound last. So every tool that can write takes an
// optional `session` — the caller saying who it is, validated by the same
// shared gate as the X-Amalit-Session header — and, on a connection bound
// to more than one actor, a writing call that does not say is REFUSED
// instead of guessed at.
//
// FAIL-CLOSED by construction: a tool is gated unless it is listed below as
// one that writes nothing on the caller's behalf. A new tool therefore gets
// the gate without anyone remembering to add it; forgetting the other way
// only costs an ambiguous caller one `session` argument.
export const ACTOR_NEUTRAL_TOOLS: ReadonlySet<string> = new Set([
  // Reads and searches.
  'amalit_search', 'amalit_list_memories', 'amalit_server_info', 'amalit_list_apps', 'amalit_list_scopes',
  'amalit_scope_explain', 'amalit_list_channels', 'amalit_register_list', 'amalit_find_nodes', 'amalit_get_node',
  'amalit_get_nodes', 'amalit_get_next_node', 'amalit_match_paths', 'amalit_agent_boot_prompt', 'amalit_list_nodes', 'amalit_get_object', 'amalit_find_objects',
  'amalit_get_run', 'amalit_whoami', 'amalit_channel_read', 'amalit_team_chat_read', 'amalit_team_chat_search',
  'amalit_list_workers', 'amalit_get_worker', 'amalit_team_work_items',
  'amalit_list_comments', 'amalit_get_comment', 'amalit_team_chat_mark_read',
  'amalit_list_recovery_nodes', 'amalit_list_recovery_edges', 'amalit_get_recovery_node',
  // #1705 — agent-task reads (each takes its own optional session).
  'amalit_task_get', 'amalit_task_list', 'amalit_team_events',
  // #1706 — availability read (its own optional session).
  'amalit_team_availability',
  // #1707 — the team roster read (its own optional session).
  'amalit_team_roster',
  // #1926 — the stall schedule read (its own optional session).
  'amalit_stall_schedule_get',
  // #1747 — ticker reads (each takes its own optional session; wake settings enforces the write rule itself).
  'amalit_ticker_list', 'amalit_worker_wake_settings', 'amalit_due_wakes', 'amalit_delivery_settings_get',
  // #2024 — the Agent ticker-template list (a read through the Agent's own gate).
  'amalit_agent_ticker_template_list', 'amalit_agent_ticker_subscription_list',
  // #2022 — the stop-signal list (its own optional session).
  'amalit_stop_signal_list',
  // #1562 — the page-monitor watch list (acts as the connection's user; writes nothing).
  'amalit_web_poll_list',
  // #3711 — amalit_create_grant acts as the person and clears any worker binding itself (src/mcp/grantTools.ts); no session argument.
  'amalit_create_grant',
  'amalit_list_secrets', 'amalit_get_secret', // #3998: metadata reads, never a reveal or write.
  // Per-connection selections and key handling: nothing authored.
  'amalit_set_active_memory', 'amalit_set_active_app', 'amalit_set_active_org', 'amalit_set_active_scope',
  'amalit_unlock_memory', 'amalit_lock_memory',
  // Binding itself: it is how a caller SAYS who it is.
  'amalit_start_session',
  // #1956 — recovering a binding is binding: it is how a fresh context says who it is.
  'amalit_resume_session',
]);

// ── #2260: the caller-session gate's `session` field, also built once ─────────
// The #1701 gate adds an optional `session` field to every writing tool's shape. Rebuilding that spread per
// instance would allocate a fresh object and a fresh field schema for every tool in every session and defeat the
// sharing below, so the widened shape is memoised on the (shared) source shape's identity. A shape that is not
// shared (one that captures per-session state and stays inline) gets its own entry that dies with it.
const SESSION_PARAM_DESCRIPTION =
  'Your worker session id (from amalit_start_session or amalit_whoami). Attributes this write to that ' +
  'session\'s worker. Optional on a connection bound to one worker; REQUIRED when the connection carries ' +
  'more than one worker\'s session (several chat sessions on one host), where a write without it is ' +
  'refused SESSION_AMBIGUOUS (#1701).';
/**
 * #5857: the actor-neutral tools that take no `session` argument on the sessionless path.
 *   - starting and resuming bind a session, they do not run inside one;
 *   - `amalit_create_grant` acts as the person and clears any binding itself (no session argument, #3711).
 * Lock and unlock left this list in #6233: on the sessionless path they hold the key under the session the call names.
 */
export const SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS: ReadonlySet<string> = new Set([
  'amalit_start_session', 'amalit_resume_session', 'amalit_create_grant',
]);
const SESSION_FIELD_SCHEMA = z.string().optional().describe(SESSION_PARAM_DESCRIPTION);
const shapeWithSession = new WeakMap<object, Record<string, unknown>>();
/**
 * #5857 (H2): the `session` argument of a READ tool on the sessionless path. The request layer resolves it (an id, or the
 * handle the server minted when the session opened) before the tool runs; a name that is not one of the caller's open
 * sessions answers `[session_not_bound]` and reads nothing.
 */
const READ_SESSION_FIELD_SCHEMA = z.string().optional().describe(
  'Your session, by id or by the handle amalit_start_session returned (amalit_whoami lists both). This call then runs in that ' +
  'session\'s App, memory, organization and scope instead of the ones this connection last stored, which another chat on the ' +
  'same client may have changed. A name that is not one of your open sessions is refused [session_not_bound] and nothing is read.',
);
const shapeWithReadSession = new WeakMap<object, Record<string, unknown>>();
export function withReadSessionField(shape: Record<string, unknown>): Record<string, unknown> {
  let widened = shapeWithReadSession.get(shape);
  if (!widened) {
    widened = { ...shape, session: READ_SESSION_FIELD_SCHEMA };
    shapeWithReadSession.set(shape, widened);
  }
  return widened;
}
export function withSessionField(shape: Record<string, unknown>): Record<string, unknown> {
  let widened = shapeWithSession.get(shape);
  if (!widened) {
    widened = { ...shape, session: SESSION_FIELD_SCHEMA };
    shapeWithSession.set(shape, widened);
  }
  return widened;
}
