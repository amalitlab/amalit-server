/**
 * hadron-server#46 seam B: inline tool families moved out of createMcpServerInstance (server.ts) into one module each,
 * registered at the same position, unchanged.
 *
 * Pinned here:
 * (1) Source-dependency rule (the seam A rule): no family module depends on server.ts through any chain of relative
 *     imports, type-only edges included; unresolved and computed specifiers fail the test.
 * (2) Registration moved, not copied: each tool name is registered exactly once, in its family module, and by no
 *     `server.tool(` / `off(` call left in server.ts.
 * Behaviour is pinned by the tool-surface golden (__golden__/toolSurface2260.json), the #3082 disabled-tool pins and the
 * existing MCP suites, which these moves leave unchanged.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { chainTo } from '../../shared/test/serverSeam46.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(resolve(HERE, p), 'utf8');

/** Each family module, with the tool names it registers (relative to src/composition/mcp). */
const FAMILIES: Record<string, string[]> = {
  'scopeTools.ts': ['hadron_list_scopes', 'hadron_create_scope', 'hadron_update_scope', 'hadron_delete_scope', 'hadron_scope_explain'],
  'recoveryTools.ts': ['hadron_list_recovery_nodes', 'hadron_list_recovery_edges', 'hadron_get_recovery_node', 'hadron_restore_node'],
  'channelTools.ts': ['hadron_list_channels', 'hadron_create_channel'],
  'registerTools.ts': ['hadron_register_list', 'hadron_register_add', 'hadron_register_remove'],
};

/** A registration call: `server.tool('name'` or `off('name'`, the name on the same or the next line. */
const registrations = (source: string, name: string): number =>
  [...source.matchAll(new RegExp(`(?:server\\.tool|off)\\(\\s*'${name}'`, 'g'))].length;

describe('hadron-server#46 seam B', () => {
  it.each(Object.keys(FAMILIES))('%s: no import chain reaches server.ts; every relative import resolves; no import() is computed', (f) => {
    const { chain, unresolved, computed } = chainTo(resolve(HERE, f));
    expect(unresolved, 'relative imports the walk could not resolve (an unresolved edge could hide a chain)').toEqual([]);
    expect(computed, 'dynamic imports with a computed specifier (their target cannot be known, so it could be server.ts)').toEqual([]);
    expect(chain, `dependency chain: ${chain?.join(' -> ')}`).toBeNull();
  }, 120_000);

  it('each tool is registered once, in its family module, and no longer in server.ts', () => {
    const server = read('server.ts');
    for (const [file, names] of Object.entries(FAMILIES)) {
      const source = read(file);
      for (const name of names) {
        expect(registrations(source, name), `${name} is not registered exactly once in ${file}`).toBe(1);
        expect(registrations(server, name), `${name} is still registered in server.ts`).toBe(0);
      }
    }
  });
});
