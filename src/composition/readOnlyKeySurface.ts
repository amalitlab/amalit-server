/**
 * amalit-server#9906 (cor:dmo:060:20; Xabat's condition 9): what the App key that reads private memory may call on the MCP
 * surface. ONE closed list, deny by default: a tool that is not here is refused for such a key before its handler runs, so a tool
 * added later is closed to it until someone reads the tool and adds it. The GraphQL half is `readOnlyKeyPlugin` (every operation
 * that is not a query is refused), and the one other door that writes for a key, `POST /sessions/:id/outcome`, asks
 * `refuseReadOnlyKey` itself.
 *
 * A tool is listed when it writes nothing a person can see: a read, a search, a list, a check. Left out on purpose, and stays out
 * until each is read: every create, update, delete, move, restore, lock and unlock; a session's start and end; the active
 * App, memory, organization and scope selections (they are kept for the client, #1012); `amalit_sync_graph` (it syncs a memory's
 * Git source); the record of a content validation (`amalit_validate` itself only checks and is listed); running an action or a task; every question, comment and review write; a read
 * mark; `amalit_get_secret` and `amalit_list_secrets` (secret metadata: the key reads memory, not secrets; Rook's ruling on #9957, fail
 * closed). The key's own use stamp (`last_used_at`), the usage record of a call and the audit row of a use are allowed: they are
 * bookkeeping, not what the person wrote.
 */
import type { AuthContext } from '../modules/auth/middleware/auth.js';
import { READ_ONLY_KEY_MESSAGE } from '../shared/lib/refusals.js';

export const READ_ONLY_KEY_TOOLS: ReadonlySet<string> = new Set(`
  agent_boot_prompt agent_processes agent_task_lint agent_tasks agent_ticker_subscription_list check_node_schema
  find_nodes find_objects get_automation_team_snapshot_grant get_comment get_instructions get_next_node get_node get_nodes
  get_object get_question get_recovery_node get_run list_apps list_automation_team_snapshot_grants list_comments
  list_memories list_nodes list_question_logs list_questions list_recovery_edges list_recovery_nodes list_scopes
  match_paths preview_automation scope_explain search server_info validate web_poll_list whoami
`.trim().split(/\s+/).map((name) => `amalit_${name}`));

/** The MCP answer of a refused call, or null when the caller may call the tool. */
export function readOnlyKeyToolRefusal(auth: Pick<AuthContext, 'readOnlyKey'>, tool: string): { isError: true; content: Array<{ type: 'text'; text: string }> } | null {
  if (auth.readOnlyKey !== true || READ_ONLY_KEY_TOOLS.has(tool)) return null;
  return { isError: true, content: [{ type: 'text', text: `[read_only_key] ${READ_ONLY_KEY_MESSAGE} Nothing was written.` }] };
}
