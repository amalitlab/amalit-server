/**
 * #1701 — the caller-session gate covers the whole tool manifest.
 *
 * The gate is fail-closed: every tool is gated, and so offers `session`, unless
 * it is listed as writing nothing on the caller's behalf. This pins that list
 * from both sides, so adding a tool, or moving one onto the list, is a visible
 * decision in review rather than a silent hole in attribution.
 */
import { describe, expect, it } from 'vitest';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

/** Mirror of ACTOR_NEUTRAL_TOOLS in createMcpServerInstance — keep in step on purpose. */
const ACTOR_NEUTRAL = new Set([
  // Recovery reads select existing data; restore remains an attributed write.
  'amalit_list_recovery_nodes', 'amalit_list_recovery_edges', 'amalit_get_recovery_node',
  'amalit_search', 'amalit_list_memories', 'amalit_server_info', 'amalit_list_apps', 'amalit_list_scopes',
  'amalit_scope_explain', 'amalit_find_nodes', 'amalit_get_node',
  // #3843 — the served boot-prompt read: a pure read, no record written.
  'amalit_get_nodes', 'amalit_get_next_node', 'amalit_match_paths', 'amalit_agent_boot_prompt', 'amalit_list_nodes', 'amalit_get_object', 'amalit_find_objects',
  'amalit_get_run', 'amalit_whoami',
  'amalit_list_comments', 'amalit_get_comment',
  'amalit_set_active_memory', 'amalit_set_active_app', 'amalit_set_active_org', 'amalit_set_active_scope',
  'amalit_unlock_memory', 'amalit_lock_memory',
  'amalit_start_session',
  // #1562 — the watch list acts as the connection's user and writes nothing.
  'amalit_web_poll_list',
  'amalit_list_secrets', 'amalit_get_secret', // #3998: metadata-only reads.
]);

/** Neutral tools that define their own `session` parameter (it is not the gate's). */
const NEUTRAL_WITH_OWN_SESSION = new Set<string>([]);

const hasParam = (server: ReturnType<typeof createTestableMcpServer>, tool: string, param: string): boolean => {
  try {
    server.toolParamSchema(tool, param);
    return true;
  } catch {
    return false;
  }
};

describe('#1701 caller-session gate: manifest coverage', () => {
  const server = createTestableMcpServer({ workerCredential: null, userId: 'gate-coverage', roles: [] });

  it('every tool that can write offers a way to name the caller\'s session', () => {
    const missing = server
      .toolNames()
      .filter((t) => !ACTOR_NEUTRAL.has(t))
      .filter((t) => !hasParam(server, t, t === 'amalit_end_session' ? 'id' : 'session'));
    expect(missing).toEqual([]);
  });

  it('the neutral list is exactly what the gate skips: none of them gains a session parameter', () => {
    const injected = [...ACTOR_NEUTRAL]
      .filter((t) => !NEUTRAL_WITH_OWN_SESSION.has(t))
      .filter((t) => hasParam(server, t, 'session'));
    expect(injected).toEqual([]);
  });

  it('the neutral list names only registered tools (a rename cannot leave a stale exemption)', () => {
    const registered = new Set(server.toolNames());
    expect([...ACTOR_NEUTRAL].filter((t) => !registered.has(t))).toEqual([]);
  });

  it('the injected parameter tells the caller when it is required', () => {
    expect(server.toolParamDescription('amalit_create_node', 'session')).toMatch(/SESSION_AMBIGUOUS/);
  });
});
