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
 * (3) Each family's registration function is called exactly once, in server.ts or in core's list of groups (#7499).
 * Behaviour is pinned by the tool-surface golden (__golden__/toolSurface2260.json), the #3082 disabled-tool pins and the
 * existing MCP suites, which these moves leave unchanged.
 */
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { chainTo } from '../../shared/test/serverSeam46.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(resolve(HERE, p), 'utf8');

type Via = 'server.tool' | 'off';
type Family = { register: string | string[]; tools: Record<string, Via> };

/** Each family module (relative to src/composition/mcp): its registration function and its tools by mechanism. */
const FAMILIES: Record<string, Family> = {
  '../../modules/core/mcp/scopeTools.ts': {
    register: 'registerScopeTools',
    tools: {
      amalit_list_scopes: 'server.tool',
      amalit_create_scope: 'server.tool',
      amalit_update_scope: 'server.tool',
      amalit_delete_scope: 'server.tool',
      amalit_scope_explain: 'server.tool',
    },
  },
  '../../modules/core/mcp/recoveryTools.ts': {
    register: 'registerRecoveryTools',
    tools: {
      amalit_list_recovery_nodes: 'server.tool',
      amalit_list_recovery_edges: 'server.tool',
      amalit_get_recovery_node: 'server.tool',
      amalit_restore_node: 'server.tool',
    },
  },
  'resumeAndCastTools.ts': {
    register: 'registerResumeAndCastTools',
    tools: {
      amalit_create_resume_claim: 'off',
      amalit_resume_session: 'off',
      amalit_cast_worker: 'off',
    },
  },
  'teamChatTools.ts': {
    register: 'registerTeamChatTools',
    tools: {
      amalit_channel_post: 'off',
      amalit_channel_read: 'off',
      amalit_team_chat_post: 'off',
      amalit_team_chat_read: 'off',
      amalit_team_chat_search: 'off',
      amalit_team_chat_mark_read: 'off',
    },
  },
  'workerRosterTools.ts': {
    register: 'registerWorkerRosterTools',
    tools: {
      amalit_list_workers: 'off',
      amalit_get_worker: 'off',
      amalit_delete_worker: 'off',
      amalit_update_worker: 'off',
      amalit_change_worker_agent: 'off',
      amalit_set_worker_reports_to: 'off',
    },
  },
  'workRecordTools.ts': {
    register: 'registerWorkRecordTools',
    tools: {
      amalit_record_work: 'off',
      amalit_team_work_items: 'off',
    },
  },
  'channelTools.ts': {
    register: 'registerChannelTools',
    tools: { amalit_list_channels: 'off', amalit_create_channel: 'off' },
  },
  'registerTools.ts': {
    register: 'registerChatRegisterTools',
    tools: { amalit_register_list: 'off', amalit_register_add: 'off', amalit_register_remove: 'off' },
  },
  '../../modules/core/mcp/objectTools.ts': {
    register: 'registerObjectTools',
    tools: {
      amalit_create_object: 'server.tool',
      amalit_get_object: 'server.tool',
      amalit_update_object: 'server.tool',
      amalit_delete_object: 'server.tool',
      amalit_find_objects: 'server.tool',
    },
  },
  'runTools.ts': {
    register: 'registerRunTools',
    tools: { amalit_run_action: 'server.tool', amalit_get_run: 'server.tool', amalit_run_task: 'server.tool' },
  },
  '../../modules/core/mcp/validateTools.ts': {
    register: 'registerValidateTools',
    tools: { amalit_validate: 'server.tool', amalit_check_node_schema: 'server.tool' },
  },
  'syncGraphTool.ts': {
    register: 'registerSyncGraphTool',
    tools: { amalit_sync_graph: 'server.tool' },
  },
  // Slice 1 (#46): the selection and identity tools. Registration order is part of the tool surface, so one module holds four
  // register functions, each called where its tools were registered.
  'selectionTools.ts': {
    register: ['registerActiveMemoryTool', 'registerServerAppOrgTools', 'registerActiveScopeTool', 'registerWhoamiTool'],
    tools: {
      amalit_set_active_memory: 'server.tool',
      amalit_server_info: 'server.tool',
      amalit_list_apps: 'server.tool',
      amalit_set_active_app: 'server.tool',
      amalit_set_active_org: 'server.tool',
      amalit_set_active_scope: 'server.tool',
      amalit_whoami: 'server.tool',
    },
  },
  // Slice 2 (#46): the session tools, two register functions (the resume and suspend tools are registered between them).
  'sessionTools.ts': {
    register: ['registerStartSessionTool', 'registerEndSessionTool'],
    tools: { amalit_start_session: 'server.tool', amalit_end_session: 'server.tool' },
  },
  // Slice 3 (#46, the last): search and create_app_memory, two register functions (the core tools sit between them).
  'searchAndAppMemoryTools.ts': {
    register: ['registerSearchTool', 'registerCreateAppMemoryTool'],
    tools: { amalit_search: 'server.tool', amalit_create_app_memory: 'server.tool' },
  },
  '../../modules/core/mcp/edgeTools.ts': {
    register: 'registerEdgeTools',
    tools: { amalit_create_edge: 'server.tool', amalit_update_edge: 'server.tool', amalit_delete_edge: 'server.tool' },
  },
};

/**
 * #7499: core's families register through its manifest: `coreTools.ts` calls each registration function, and `server.ts`
 * calls the named group (`coreThroughManifest6896.test.ts` holds that it calls every group once).
 */
const CORE_TOOLS = '../../modules/core/mcp/coreTools.ts';
const registrarOf = (family: string): string => (family.startsWith('../../modules/core/') ? CORE_TOOLS : 'server.ts');

type Registration = { name: string; via: Via };

/** Every `server.tool('name', ...)` and `off('name', ...)` call of a file, by its syntax tree. */
function registrationsOf(file: string): Registration[] {
  return registrationsInSource(file, read(file));
}

/** The same read over source text, so a fixture can be checked without a file. */
function registrationsInSource(name: string, text: string): Registration[] {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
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

/**
 * Every module a file imports a `register...Tools` function from, as a path relative to src/composition/mcp, by the
 * syntax tree (so a family outside the seam B table, such as the grant or secret tools, is scanned too).
 */
function registerModulesOf(file: string): string[] {
  const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith('.')) continue;
    const named = st.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    if (named.elements.some((e) => /^register[A-Za-z0-9]*Tools?$/.test(e.name.text))) {
      const path = relative(HERE, resolve(HERE, dirname(file), st.moduleSpecifier.text.replace(/\.js$/, '.ts')));
      found.push(path);
    }
  }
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

  it('no tool is registered twice across server.ts and every register function module it imports', () => {
    const modules = [...registerModulesOf('server.ts'), ...registerModulesOf(CORE_TOOLS)];
    // Not vacuous: the seam B families and a module outside the table are all found.
    expect(modules).toEqual(expect.arrayContaining(['../../modules/core/mcp/scopeTools.ts', '../../modules/core/mcp/commentTools.ts', 'syncGraphTool.ts', 'runTools.ts', '../../modules/platform/mcp/secretTools.ts']));
    const files = [...new Set(['server.ts', ...modules])];
    const seen = new Map<string, string[]>();
    for (const file of files) for (const r of registrationsOf(file)) seen.set(r.name, [...(seen.get(r.name) ?? []), file]);
    const twice = [...seen].filter(([, at]) => at.length > 1);
    expect(twice, 'tools registered in more than one place').toEqual([]);
  });

  it('a duplicate registration fails the pin whatever its quote style (negative fixture)', () => {
    const single = registrationsInSource('f.ts', "server.tool('amalit_get_object', 'd', {}, async () => 1);");
    const double = registrationsInSource('f.ts', 'server.tool("amalit_get_object", "d", {}, async () => 1);');
    const tmpl = registrationsInSource('f.ts', 'off(`amalit_get_object`, "d", {}, async () => 1);');
    expect(single).toEqual([{ name: 'amalit_get_object', via: 'server.tool' }]);
    expect(double).toEqual(single);
    expect(tmpl).toEqual([{ name: 'amalit_get_object', via: 'off' }]);
    // The real check, applied to the fixture: the family's own registration plus a double-quoted copy is two, not one.
    const real = registrationsOf('../../modules/core/mcp/objectTools.ts').filter((r) => r.name === 'amalit_get_object');
    expect(real).toHaveLength(1);
    expect([...real, ...double].filter((r) => r.name === 'amalit_get_object')).toHaveLength(2);
  });

  it('each family registration function is called exactly once: in server.ts, or in core\'s list of groups', () => {
    for (const [file, { register: registers }] of Object.entries(FAMILIES)) {
      const [registrar, other] = registrarOf(file) === CORE_TOOLS ? [CORE_TOOLS, 'server.ts'] : ['server.ts', CORE_TOOLS];
      for (const register of [registers].flat()) {
        expect(callsOf(registrar, register), `${register} calls in ${registrar}`).toBe(1);
        expect(callsOf(other, register), `${register} calls in ${other}`).toBe(0);
      }
    }
  });

  // #46 slice 4 (the last): the line pin. server.ts held 3,637 lines before the disabled team-cut tools moved out; a tool
  // added inline again starts the climb back, so the file stays under 3,000 and a new tool goes in a family module.
  it('server.ts stays under 3,000 lines', () => {
    expect(read('server.ts').split('\n').length).toBeLessThan(3000);
  });
});
