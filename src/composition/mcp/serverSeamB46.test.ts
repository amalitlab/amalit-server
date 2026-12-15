/**
 * hadron-server#46 seam B: inline tool families moved out of createMcpServerInstance (server.ts) into one module each,
 * registered at the same position, unchanged.
 *
 * Pinned here:
 * (1) Source-dependency rule (the seam A rule): no family module depends on server.ts through any chain of relative
 *     imports, type-only edges included; unresolved and computed specifiers fail the test.
 * (2) Registration moved, not copied: the registration calls of server.ts and of every family module are read from the
 *     syntax tree (a comment or a string is not a call), and each moved tool is registered exactly once across all of
 *     them, in its own family module, by its recorded mechanism (`server.tool` for an enabled tool, `off` for a tool
 *     disabled in the MCP team cut, #3082: switching one on or off is a change to this table).
 * (3) Each family's registration function is called exactly once in server.ts.
 * Behaviour is pinned by the tool-surface golden (__golden__/toolSurface2260.json), the #3082 disabled-tool pins and the
 * existing MCP suites, which these moves leave unchanged.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { chainTo } from '../../shared/test/serverSeam46.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(resolve(HERE, p), 'utf8');

type Via = 'server.tool' | 'off';
type Family = { register: string; tools: Record<string, Via> };

/** Each family module (relative to src/composition/mcp): its registration function and its tools by mechanism. */
const FAMILIES: Record<string, Family> = {
  'scopeTools.ts': {
    register: 'registerScopeTools',
    tools: {
      hadron_list_scopes: 'server.tool',
      hadron_create_scope: 'server.tool',
      hadron_update_scope: 'server.tool',
      hadron_delete_scope: 'server.tool',
      hadron_scope_explain: 'server.tool',
    },
  },
  'recoveryTools.ts': {
    register: 'registerRecoveryTools',
    tools: {
      hadron_list_recovery_nodes: 'server.tool',
      hadron_list_recovery_edges: 'server.tool',
      hadron_get_recovery_node: 'server.tool',
      hadron_restore_node: 'server.tool',
    },
  },
  'channelTools.ts': {
    register: 'registerChannelTools',
    tools: { hadron_list_channels: 'off', hadron_create_channel: 'off' },
  },
  'registerTools.ts': {
    register: 'registerChatRegisterTools',
    tools: { hadron_register_list: 'off', hadron_register_add: 'off', hadron_register_remove: 'off' },
  },
};

type Registration = { name: string; via: Via };

/** Every `server.tool('name', ...)` and `off('name', ...)` call of a file, by its syntax tree. */
function registrationsOf(file: string): Registration[] {
  const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const found: Registration[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.arguments.length > 0) {
      const callee = n.expression;
      const via: Via | null = ts.isIdentifier(callee) && callee.text === 'off'
        ? 'off'
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'server' && callee.name.text === 'tool'
          ? 'server.tool'
          : null;
      const first = n.arguments[0];
      if (via && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) found.push({ name: first.text, via });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** The number of calls `fn(...)` in a file, by its syntax tree. */
function callsOf(file: string, fn: string): number {
  const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === fn) count += 1;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return count;
}

describe('hadron-server#46 seam B', () => {
  it.each(Object.keys(FAMILIES))('%s: no import chain reaches server.ts; every relative import resolves; no import() is computed', (f) => {
    const { chain, unresolved, computed } = chainTo(resolve(HERE, f));
    expect(unresolved, 'relative imports the walk could not resolve (an unresolved edge could hide a chain)').toEqual([]);
    expect(computed, 'dynamic imports with a computed specifier (their target cannot be known, so it could be server.ts)').toEqual([]);
    expect(chain, `dependency chain: ${chain?.join(' -> ')}`).toBeNull();
  }, 120_000);

  it('each tool is registered exactly once across server.ts and every family module: in its own module, by its mechanism', () => {
    const files = ['server.ts', ...Object.keys(FAMILIES)];
    const all = files.flatMap((file) => registrationsOf(file).map((r) => ({ ...r, file })));
    for (const [file, family] of Object.entries(FAMILIES)) {
      for (const [name, via] of Object.entries(family.tools)) {
        const at = all.filter((r) => r.name === name);
        expect(at, `${name} must be registered exactly once, in ${file} via ${via}`).toEqual([{ name, via, file }]);
      }
    }
  });

  it('each family registration function is called exactly once in server.ts', () => {
    for (const { register } of Object.values(FAMILIES)) {
      expect(callsOf('server.ts', register), `${register} calls in server.ts`).toBe(1);
    }
  });
});
