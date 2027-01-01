/**
 * hadron-server#9493 (A3 of #9490): the memory-only harness (`src/composition/memoryOnly/testable.ts`) that the tests of `core` take in
 * place of the full server's `createTestableMcpServer`. It has the same shape, serves `core`'s tools and no others, and each tool it serves
 * has the description and the input shape the full server gives it.
 */
import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { createTestableMcpServer as fullServer } from '../mcp/server.js';
import { createTestableMcpServer as memoryOnly } from '../memoryOnly/testable.js';

const auth: AuthContext = { workerCredential: null, userId: 'u-9493', roles: [] };
// Tools the full server registers outside `core`'s manifest (memoryOnly/mcp.ts: not served there).
const OUTSIDE_CORE = ['amalit_search', 'amalit_whoami', 'amalit_server_info', 'amalit_set_active_memory', 'amalit_set_active_app', 'amalit_start_session', 'amalit_run_action'];

describe('#9493 the memory-only test harness', () => {
  const small = memoryOnly(auth);
  const full = fullServer(auth);

  it('serves core\'s tools: every name is one the full server lists, and many are served', () => {
    const names = small.toolNames();
    expect(names.length).toBeGreaterThanOrEqual(40);
    for (const name of names) expect(full.toolNames(), name).toContain(name);
    expect(names).toContain('amalit_get_node');
  });

  it('leaves out the tools the full server registers outside core\'s manifest, and a call to one throws as an unregistered tool does', async () => {
    for (const name of OUTSIDE_CORE) {
      expect(full.toolNames(), `the full server has ${name}`).toContain(name);
      expect(small.toolNames(), name).not.toContain(name);
      await expect(small.callTool(name, {}), name).rejects.toThrow(`Tool not registered: ${name}`);
    }
  });

  it('each tool it serves has the full server\'s description', () => {
    for (const name of small.toolNames()) expect(small.toolDescription(name), name).toBe(full.toolDescription(name));
  });

  it('takes the same two parameters as the full server\'s harness: the caller and the session options', () => {
    expect(memoryOnly.length).toBe(fullServer.length);
  });

  it('carries the session options and leaves them without effect: there are no sessions, Apps or selections here, so the tools are the same', () => {
    const withOptions = memoryOnly(auth, { sessionId: 's-9493', cachedAppResolution: { kind: 'multi-app' }, isReconnect: true, clientKey: 'c-9493', restoredMemoryUrn: 'hrn:mem:x:y', restoredOrgId: 'o', restoredScopeId: 'sc' });
    expect(withOptions.toolNames()).toEqual(small.toolNames());
    for (const name of small.toolNames()) expect(withOptions.toolDescription(name), name).toBe(small.toolDescription(name));
  });

  it('has the shape of the full server\'s harness', () => {
    for (const key of Object.keys(full)) expect(typeof (small as unknown as Record<string, unknown>)[key], key).toBe('function');
  });
});
