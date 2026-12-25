#!/usr/bin/env node
// Step 4 of the Hadron → Amalit rename (#4534): the MCP tools (pull request 1) and the run tools (pull request 2) become
// `amalit_*`.
//
// The script is the change, as in step 1: review the lists below. After merging main, re-run it instead of resolving
// conflicts in renamed text by hand; it is idempotent.
//
//   node scripts/rename/rename-mcp-tools.mjs            # rewrite the tracked files in place
//   node scripts/rename/rename-mcp-tools.mjs --check    # exit 1 and list the lines it would still change
//
// After a write, regenerate the tool-surface golden:
//
//   UPDATE_TOOL_GOLDEN=1 pnpm -s vitest run src/modules/platform/mcp/server.sharedToolShapes2260.test.ts
//
// It changes names on the closed lists, and a standalone `hadron_` that is the start of a name built or matched by part
// (PART below: `hadron_` followed by `${`, `*`, `set_active_`, `register_`, `chatbot_`, or `create_${` / `update_${`),
// whether in a name or in a comment. A comment that means a FORMER name must not put `hadron_` in front of one of those
// (write "a former `hadron_` name"), or the script rewrites it (#8160 F1). A line that names a former name on purpose
// carries the marker `rename:keep` (in a comment, or an HTML comment in a doc) and is left as written: the WHOLE line is
// exempt, so any other former name on it stays unrewritten too (keep the marker on a line that names only what it
// must). `hadron_*` is also the prefix of database functions, triggers and test databases; those are not touched. A name
// an MCP tool and a run tool share is renamed everywhere: there is no run-tool context to keep a former name in (pull
// request 1 had one, as a hand-made list; BLIND F2 on #7715).

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const check = process.argv.includes('--check');

/** Served over MCP. */
const LIVE = [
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
];
/** Registered through `off(...)`: switched off, the code is kept (src/shared/mcp/disabledTools.ts). */
const SWITCHED_OFF = [
  'ack_wakes', 'agent_ticker_template_create', 'agent_ticker_template_delete', 'agent_ticker_template_list',
  'agent_ticker_template_update', 'alarm_ack', 'cast_worker', 'change_worker_agent', 'channel_post', 'channel_read',
  'create_channel', 'create_resume_claim', 'delete_worker', 'delivery_settings_get', 'delivery_settings_set',
  'due_wakes', 'external_tasks_report', 'external_tasks_report_set', 'get_worker', 'list_channels', 'list_workers',
  'model_family_availability_set', 'record_work', 'register_add', 'register_list', 'register_remove', 'resume_session',
  'role_list_set', 'role_lists', 'saturation_wake_roles', 'saturation_wake_roles_set', 'set_team_pause',
  'set_worker_reports_to', 'stall_schedule_get', 'stall_schedule_set', 'stop_signal_lift', 'stop_signal_list',
  'stop_signal_set', 'task_assign', 'task_blocker_add', 'task_blocker_remove', 'task_cancel', 'task_create',
  'task_finish', 'task_get', 'task_list', 'task_make_ready', 'task_park', 'task_priority_set', 'task_progress',
  'task_reassign', 'task_start', 'task_update', 'team_availability', 'team_chat_inbox', 'team_chat_inbox_ack',
  'team_chat_mark_read', 'team_chat_post', 'team_chat_read', 'team_chat_search', 'team_events', 'team_roster',
  'team_work_items', 'ticker_create', 'ticker_delete', 'ticker_list', 'ticker_subscribe', 'ticker_unsubscribe',
  'ticker_update', 'update_worker', 'worker_availability_set', 'worker_wake_settings',
];
/** Deleted tools that tests and comments still name, mostly to pin that they are gone. */
const RETIRED = [
  'team_attention', 'team_attention_page', 'team_attention_switchover', 'set_automation_read_grant',
  'revoke_automation_read_grant', 'list_automation_read_grants', 'isolate_worker', 'clear_worker_isolation', 'chatbot',
  'chatbot_start', 'chatbot_send', 'chatbot_process', 'chatbot_get_routing_map', 'chatbot_get_route_history',
  'chatbot_push_goal', 'chatbot_pop_goal', 'chatbot_add_training_entry', 'chatbot_define_persona',
  'chatbot_list_personas', 'chatbot_run_persona', 'task_untracked', 'task_untracked_list', 'task_untracked_claim',
  'start_agent_session', 'link_memory_to_user',
];
/** Run tools (src/composition/lib/runner/tools/index.ts): stored flows and policies keep their former names, which
 *  src/modules/platform/lib/runner/runToolNames.ts translates. Names an MCP tool also has are on LIVE. */
const RUN = [
  'child_runs', 'fail', 'list_grants', 'log', 'read_node', 'read_secret', 'send_email', 'send_sms', 'spawn', 'store_file',
  'team_snapshot', 'withdraw_grant',
];

const SKIP_PATH = [
  /^prisma\/migrations\//,
  /^prisma\/.*\.sql$/, // function bodies must equal the applied migrations'
  /^scripts\/rename\//,
  /^AGENTS\.md$/, // tells agents which tools to call NOW: it follows when the host they use serves the new names
  /^src\/shared\/mcp\/renamedToolNames\.ts$/, // the table of former names
  /^src\/modules\/platform\/lib\/runner\/runToolNames\.ts$/, // the table of former run-tool names
  /(?:runToolPolicyChain8160|resolveRunTools8160)\.test\.ts$/, // pin the former run-tool names on purpose (#8160)
  /^src\/shared\/lib\/renamedRequestNames/, // former cookies
  /[Tt]oolRename4534\.test\.ts$/, // call and store the former names on purpose
  /(?:toolRenameFollowups|renameMcpTools)7861\.test\.ts$/, // call and store the former names on purpose (#7861)
  /taskIntakeRetired4085\.test\.ts$/, // pins that retired names are gone under both prefixes
  /toolSurface2260\.json$/, // generated
  /^src\/composition\/mcp\/version-notes\//, // the version notes say what a version shipped, under the names of the time (#8581)
];
/** The version log says what a version shipped, under the names it had then (its notes directory is in SKIP_PATH, #8581). */
const VERSION_LOG = 'src/composition/mcp/deploymentInfo.ts';
/** A version-log comment line (#7861): `//`, or the start of a plain block comment (`/*`, not the `/**` of a doc). */
const isVersionLogLine = (line) => /^\s*(?:\/\/|\/\*(?!\*))/.test(line);
/** A plain block comment that starts on this line and does not end on it: its following lines are log lines too. */
const opensLogBlock = (line) => /^\s*\/\*(?!\*)/.test(line) && !line.includes('*/');

/** A line carrying this marker is left as written: it names a former tool name on purpose (stored content, a test of it). */
const KEEP = 'rename:keep';

const names = [...LIVE, ...RUN, ...SWITCHED_OFF, ...RETIRED].sort((a, b) => b.length - a.length);
const NAME = new RegExp(`(?<![A-Za-z0-9_])hadron_(${names.join('|')})(?![A-Za-z0-9_])`, 'g');
/** Names built or matched by part: hadron_${op}_node, `hadron_set_active_*`, 'hadron_chatbot_'. */
const PART = /(?<![A-Za-z0-9_])hadron_(?=\$\{|\*|(?:set_active|register|chatbot)_(?![a-z])|(?:create|update)_\$\{)/g;

let changed = 0;
// #7861: paths are the repository's, whatever directory the script runs from (the skip list is anchored at the root).
let root;
try {
  root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {
  console.error('rename-mcp-tools: not inside a git repository');
  process.exit(2);
}
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
for (const path of files) {
  if (SKIP_PATH.some((re) => re.test(path)) || !/\.(ts|mts|js|mjs|json|md|sh|ya?ml|prisma|example)$|Dockerfile/.test(path)) continue;
  const file = join(root, path);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue; // deleted from the working tree, or a gitlink (a directory)
  const before = readFileSync(file, 'utf8');
  if (!/hadron_|\b[Aa] [`'"]?amalit_/.test(before)) continue;
  let inLogBlock = false;
  const after = before.split('\n').map((line, i) => {
    if (path === VERSION_LOG) {
      const protectedLine = inLogBlock || isVersionLogLine(line);
      if (inLogBlock) inLogBlock = !line.includes('*/');
      else if (opensLogBlock(line)) inLogBlock = true;
      if (protectedLine) return line;
    }
    if (line.includes(KEEP)) return line; // a line that names a former name on purpose (#8160)
    let out = line.replace(NAME, 'amalit_$1').replace(PART, 'amalit_');
    out = out.replace(/\b([Aa]) (?=[`'"]?amalit_)/g, '$1n '); // "a hadron_x call" → "an amalit_x call"
    if (check && out !== line) console.log(`${path}:${i + 1}: ${line.trim().slice(0, 160)}`);
    return out;
  }).join('\n');
  if (after === before) continue;
  changed += 1;
  if (!check) writeFileSync(file, after);
}
console.log(`${check ? 'would change' : 'changed'} ${changed} files`);
if (check && changed) process.exit(1);
