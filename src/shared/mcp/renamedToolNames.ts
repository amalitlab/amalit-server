/**
 * #4534 step 4: the MCP tools are named `amalit_*`. Each one that existed as `hadron_*` stays callable under that name for
 * the rename window (Holger, 2026-12-20: https://github.com/amalitlab/amalit-server/issues/4534#issuecomment-7893214630).
 *
 * ONE translation: a former name becomes the current one before anything judges the call, so the gates of
 * `createMcpServerInstance` (actor, session, App-key and host-key), the in-flight slot, the request line and the tool
 * itself only ever see `amalit_*`. Two places read a raw name, because one runs before the other exists: the `tools/call`
 * wrapper (`src/composition/mcp/server.ts`) and the session check on the request body
 * (`src/modules/platform/lib/mcpNamedSession.ts`). Both ask {@link currentToolName}; no other code may know a former name.
 *
 * The table is closed. A tool added after the rename has no `hadron_*` name, and a tool that is switched off
 * (`disabledTools.ts`) is not in it, so it is unknown under both names. `toolRename4534.test.ts` holds both.
 */

/** The tools that had a `hadron_*` name while they were served, without their prefix. */
const RENAMED_TOOLS = [
  'agent_boot_prompt', 'agent_processes', 'agent_set_base', 'agent_set_index_refs', 'agent_task_lint', 'agent_tasks',
  'agent_ticker_subscription_add', 'agent_ticker_subscription_list', 'agent_ticker_subscription_remove',
  'amend_question', 'answer_question', 'ask_question', 'check_node_schema', 'create_app_memory', 'create_comment',
  'create_edge', 'create_grant', 'create_memory', 'create_node', 'create_object', 'create_parent_node', 'create_review',
  'create_scope', 'create_task', 'delete_comment', 'delete_edge', 'delete_node', 'delete_object', 'delete_scope',
  'edit_comment', 'end_session', 'find_nodes', 'find_objects', 'get_automation_team_snapshot_grant', 'get_comment',
  'get_instructions', 'get_next_node', 'get_node', 'get_nodes', 'get_object', 'get_question', 'get_recovery_node',
  'get_run', 'get_secret', 'get_signing_request', 'list_apps', 'list_automation_team_snapshot_grants', 'list_comments',
  'list_memories', 'list_nodes', 'list_question_logs', 'list_questions', 'list_recovery_edges', 'list_recovery_nodes',
  'list_scopes', 'list_secrets', 'lock_memory', 'match_paths', 'move_node', 'preview_automation', 're_adopt_automation',
  'record_content_validation', 'record_grant_use', 'reopen_comment_thread', 'replace_text', 'reply_to_comment',
  'request_signature', 'resolve_comment_thread', 'restore_node', 'retire_spec', 'retract_question_answer',
  'revoke_automation_team_snapshot_grant', 'run_action', 'run_task', 'scope_explain', 'search', 'server_info',
  'set_active_app', 'set_active_memory', 'set_active_org', 'set_active_scope', 'set_asset_public_link',
  'set_automation_team_snapshot_grant', 'start_session', 'sync_graph', 'unlock_memory', 'update_edge', 'update_node',
  'update_node_data', 'update_nodes', 'update_object', 'update_review', 'update_scope', 'update_task', 'validate',
  'web_poll_cancel', 'web_poll_list', 'whoami', 'withdraw_question', 'withdraw_signing_request',
] as const;

const CURRENT_BY_FORMER: ReadonlyMap<string, string> = new Map(RENAMED_TOOLS.map((tool) => [`hadron_${tool}`, `amalit_${tool}`]));
const FORMER_BY_CURRENT: ReadonlyMap<string, string> = new Map([...CURRENT_BY_FORMER].map(([former, current]) => [current, former]));

/** The name a call is judged and served under: `amalit_x` for a former `hadron_x`, every other value as it came. */
export function currentToolName<T>(name: T): T | string {
  return typeof name === 'string' ? CURRENT_BY_FORMER.get(name) ?? name : name;
}

/** Every former name, for the tests that hold the table against the registered tools. */
export const FORMER_TOOL_NAMES: readonly string[] = [...CURRENT_BY_FORMER.keys()];

/**
 * Whether `tools/list` also lists each renamed tool under its former name. The one switch for that answer: spec
 * cor:api:020, "The rename to `amalit_*`", answered A on 2026-12-21, so only the current names are listed. A former name
 * is callable either way.
 */
export const LIST_FORMER_TOOL_NAMES = false;

/** The `tools/list` entries to answer: as registered, or with a copy of each renamed tool under its former name. */
export function listedTools<T extends { name: string }>(tools: readonly T[], withFormerNames: boolean = LIST_FORMER_TOOL_NAMES): T[] {
  if (!withFormerNames) return [...tools];
  return [...tools, ...tools.flatMap((tool) => {
    const former = FORMER_BY_CURRENT.get(tool.name);
    return former ? [{ ...tool, name: former }] : [];
  })];
}

/**
 * #7861 item 3: the `tools/list` answer with {@link listedTools} applied. The SDK's handler answers `{ tools }`; one that
 * ever answers without a tools array is a fault to see, not a `[...undefined]` TypeError from inside the listing.
 */
export function listedAnswer(answer: unknown): { tools: Array<{ name: string }> } {
  const tools = (answer as { tools?: unknown } | null | undefined)?.tools;
  if (!Array.isArray(tools)) throw new Error('tools/list handler returned no tools array');
  return { ...(answer as object), tools: listedTools(tools as Array<{ name: string }>) };
}
