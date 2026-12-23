/**
 * #6865 (#6153): the surface export. Pins that the command reads the live MCP registry (a tool registered on a server
 * shows up) and keeps every field of a tool, that it lists the tools the tool golden pins for the same principals,
 * that it runs as a command with an empty environment and no database, that two runs print the same bytes, and the
 * small pure helpers. It does not pin the surface itself: the tool golden
 * (`src/modules/platform/mcp/server.sharedToolShapes2260.test.ts`) and the SDL checks do that.
 */
import { describe, expect, it } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildSchema } from 'graphql';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { MCP_SURFACE_PRINCIPALS } from '../../src/shared/test/mcpSurfacePrincipals.js';
import { buildMcpServer, collectSurface, mcpToolList, outDirOf, sortedSdl, stableJson, type McpServerInstance } from './export-surface.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
/** The tool golden: for each principal, `[tool name, hash]` in the order the server lists the tools. */
const GOLDEN = new URL('../../src/composition/mcp/__golden__/toolSurface2260.json', import.meta.url);
const PROBE = 'hadron_surface_probe_6865';
const SURFACE_FILES = ['auth-v1.sdl', 'core-v1.sdl', 'graphql-inventory.json', 'graphql-owners.json', 'graphql.sdl', 'mcp-tools.json'];
/**
 * #7978: the budget of a test that builds the whole surface twice in this process (every principal's MCP server, the
 * schema and the owner table). That takes about 2 s here and over 6 s on a loaded CI runner, past vitest's 5000 ms
 * default; the budget is about ten times the slowest CI run seen, so a slow runner does not fail the test.
 */
const TWO_SURFACES_MS = 60_000;

describe('#6865 pnpm modules:surface', () => {
  it('writes the six files, and a second run gives the same bytes', async () => {
    const first = await collectSurface();
    const second = await collectSurface();
    expect(Object.keys(first).sort()).toEqual(SURFACE_FILES);
    expect(second).toEqual(first);
    // Both schema files are schemas, and auth's own endpoint is a part of the whole.
    expect(buildSchema(first['graphql.sdl']).getQueryType()).toBeTruthy();
    expect(buildSchema(first['auth-v1.sdl']).getQueryType()).toBeTruthy();
    expect(first['auth-v1.sdl'].length).toBeLessThan(first['graphql.sdl'].length);
    // #7910: core's own endpoint is a part of the whole too, and it has more than auth's.
    expect(buildSchema(first['core-v1.sdl']).getQueryType()).toBeTruthy();
    expect(first['core-v1.sdl'].length).toBeGreaterThan(first['auth-v1.sdl'].length);
    expect(first['core-v1.sdl'].length).toBeLessThan(first['graphql.sdl'].length);
    // #7926: length alone would pass an empty or a wrong schema. Core's endpoint states core's own types, and every type
    // and field in it is one of the whole schema's.
    const core = buildSchema(first['core-v1.sdl']);
    const whole = buildSchema(first['graphql.sdl']);
    expect(core.getType('Memory')).toBeTruthy();
    expect(core.getType('Node')).toBeTruthy();
    for (const type of Object.values(core.getTypeMap())) {
      if (type.name.startsWith('__') || !('getFields' in type)) continue;
      const wholeType = whole.getType(type.name);
      expect(wholeType && 'getFields' in wholeType, `core-v1.sdl type ${type.name} is in graphql.sdl`).toBeTruthy();
      const wholeFields = Object.keys((wholeType as unknown as { getFields(): object }).getFields());
      for (const field of Object.keys(type.getFields())) expect(wholeFields, `${type.name}.${field}`).toContain(field);
    }
    expect(JSON.parse(first['graphql-owners.json'])).toHaveProperty('Query.memory', 'core');
    const tools = JSON.parse(first['mcp-tools.json']) as Record<string, Array<{ name: string }>>;
    // The principals and, for each, the tools are the tool golden's: the export lists what the golden pins, by name.
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, Array<[name: string, hash: string]>>;
    expect(Object.keys(tools)).toEqual(Object.keys(golden).sort());
    expect(Object.keys(golden)).toEqual(Object.keys(MCP_SURFACE_PRINCIPALS));
    for (const [principal, list] of Object.entries(tools)) {
      expect(list.length, principal).toBeGreaterThan(0);
      expect(list.map((tool) => tool.name), principal).toEqual(golden[principal].map(([name]) => name).sort());
    }
  }, TWO_SURFACES_MS);

  it('runs as a command with an empty environment and no database, and two runs write the same bytes', async () => {
    // Two processes, so nothing one run left in memory can make the other agree. Neither has an environment beyond
    // PATH; the second is given a database address nothing answers on, so a statement would fail and not hang. One
    // run names the directory as `--out <dir>`, the other as `--out=<dir>`.
    const root = mkdtempSync(join(tmpdir(), 'surface-6865-'));
    const run = (args: string[], env: Record<string, string>) =>
      promisify(execFile)(join(REPO, 'node_modules/.bin/tsx'), ['scripts/modules/export-surface.ts', ...args], { cwd: REPO, env: { PATH: process.env.PATH ?? '', ...env } });
    try {
      const [first, second] = await Promise.all([
        run(['--out', join(root, 'a', 'nested')], {}),
        run([`--out=${join(root, 'b')}`], { DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' }),
      ]);
      expect(first.stdout).toContain('Wrote graphql.sdl, auth-v1.sdl, core-v1.sdl, mcp-tools.json, graphql-owners.json, graphql-inventory.json to');
      expect(second.stdout).toContain('Wrote graphql.sdl, auth-v1.sdl, core-v1.sdl, mcp-tools.json, graphql-owners.json, graphql-inventory.json to');
      expect(readdirSync(join(root, 'a', 'nested')).sort()).toEqual(SURFACE_FILES);
      expect(readdirSync(join(root, 'b')).sort()).toEqual(SURFACE_FILES);
      for (const file of SURFACE_FILES) {
        const bytes = readFileSync(join(root, 'a', 'nested', file));
        expect(bytes.length, file).toBeGreaterThan(0);
        expect(bytes.equals(readFileSync(join(root, 'b', file))), `${file}: the two runs differ`).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);

  it('reads the registry of the server it is given: one more registered tool is one more entry, for every principal', async () => {
    const plain = JSON.parse((await collectSurface())['mcp-tools.json']) as Record<string, Array<{ name: string; description: string | null }>>;
    const withProbe = await collectSurface((auth) => {
      const server = buildMcpServer(auth);
      (server as unknown as { tool: (name: string, description: string, shape: object, handler: () => Promise<unknown>) => void })
        .tool(PROBE, 'A tool only this test registers.', {}, async () => ({ content: [] }));
      return server;
    });
    const probed = JSON.parse(withProbe['mcp-tools.json']) as typeof plain;
    expect(withProbe['mcp-tools.json']).not.toBe(stableJson(plain));
    for (const principal of Object.keys(MCP_SURFACE_PRINCIPALS)) {
      expect(plain[principal].some((tool) => tool.name === PROBE)).toBe(false);
      const added = probed[principal].filter((tool) => !plain[principal].some((before) => before.name === tool.name));
      expect(added.map((tool) => [tool.name, tool.description])).toEqual([[PROBE, 'A tool only this test registers.']]);
      expect(probed[principal]).toHaveLength(plain[principal].length + 1);
    }
  }, TWO_SURFACES_MS);

  it('lists a tool with its name, description and input schema, sorted by name', async () => {
    const list = (await mcpToolList(buildMcpServer(MCP_SURFACE_PRINCIPALS.user))) as Array<Record<string, unknown>>;
    expect(list.map((tool) => tool.name)).toEqual(list.map((tool) => tool.name).sort());
    const info = list.find((tool) => tool.name === 'amalit_server_info');
    expect(info).toBeDefined();
    expect(typeof info!.description).toBe('string');
    expect(info!.inputSchema).toMatchObject({ type: 'object' });
  });

  it('keeps every field tools/list answers for a tool, not a chosen few: a title and an output schema are in the list', async () => {
    const server = new McpServer({ name: 'surface-fields', version: '1' });
    server.registerTool(
      PROBE,
      { title: 'A probe', description: 'A tool only this test registers.', inputSchema: z.object({ a: z.string() }), outputSchema: z.object({ b: z.number() }), annotations: { readOnlyHint: true } },
      async () => ({ content: [], structuredContent: { b: 1 } }),
    );
    const [tool] = (await mcpToolList(server as McpServerInstance)) as Array<Record<string, unknown>>;
    expect(tool).toMatchObject({ name: PROBE, title: 'A probe', annotations: { readOnlyHint: true } });
    expect(tool.outputSchema).toMatchObject({ type: 'object', properties: { b: { type: 'number' } } });
  });

  // The MCP client walks the pages itself when no cursor is passed (SDK 2.4.0, `Client.listTools`); this fails if it stops.
  it('reads every page of tools/list: a tool on a later page is listed', async () => {
    const server = new McpServer({ name: 'surface-pages', version: '1' });
    server.registerTool('page_tool', { description: 'x', inputSchema: z.object({}) }, async () => ({ content: [] }));
    const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' as const } });
    const cursors: Array<string | undefined> = [];
    const low = server.server as unknown as { removeRequestHandler: (method: string) => void; setRequestHandler: (method: string, handler: (request: { params?: { cursor?: string } }) => Promise<unknown>) => void };
    low.removeRequestHandler('tools/list');
    low.setRequestHandler('tools/list', async (request) => {
      cursors.push(request.params?.cursor);
      if (request.params?.cursor === undefined) return { tools: [tool('z_first_page')], nextCursor: 'page-2' };
      if (request.params.cursor === 'page-2') return { tools: [tool('m_second_page')], nextCursor: 'page-3' };
      return { tools: [tool('a_third_page')] };
    });
    const list = await mcpToolList(server as McpServerInstance);
    expect(list.map((entry) => entry.name)).toEqual(['a_third_page', 'm_second_page', 'z_first_page']);
    expect(cursors).toEqual([undefined, 'page-2', 'page-3']);
  });

  it('prints a schema sorted, so the order of declarations does not change the file', () => {
    const one = sortedSdl('type Query { b: Int a: Int }\ntype B { x: Int }\ntype A { y: Int }');
    const other = sortedSdl('type A { y: Int }\ntype B { x: Int }\ntype Query { a: Int b: Int }');
    expect(one).toBe(other);
    expect(one.endsWith('\n')).toBe(true);
  });

  it('prints JSON with sorted keys at every depth, keeping the order of lists', () => {
    expect(stableJson({ b: 1, a: [{ d: 1, c: 2 }, 3] })).toBe(stableJson({ a: [{ c: 2, d: 1 }, 3], b: 1 }));
    expect(JSON.parse(stableJson({ list: [2, 1] })).list).toEqual([2, 1]);
    // A value JSON prints through toJSON (a date) is printed that way, not as an object with no keys.
    expect(JSON.parse(stableJson({ at: new Date('2099-01-01T00:00:00Z') }))).toEqual({ at: '2099-01-01T00:00:00.000Z' });
  });

  it('takes the directory after --out, and nothing else as one', () => {
    expect(outDirOf(['--out', '/tmp/x'])).toBe('/tmp/x');
    expect(outDirOf(['--verbose', '--out', 'rel/dir'])).toBe('rel/dir');
    expect(outDirOf([])).toBeNull();
    expect(outDirOf(['--out'])).toBeNull();
    expect(outDirOf(['--out', '--other'])).toBeNull();
    expect(outDirOf(['--out=/tmp/y'])).toBe('/tmp/y');
    expect(outDirOf(['--out=--odd'])).toBe('--odd');
    expect(outDirOf(['--out='])).toBeNull();
  });
});

// #7548, #7849: the README's `surface_diff` recipe is a shell function people paste. It is run here, as pasted, against stub `git`, `pnpm` and `diff`
// that log every call and fail on request, so what it does is checked and not the words it is written in.
describe('#7548 the README surface_diff recipe, run against stubs', () => {
  const readme = readFileSync(join(REPO, 'scripts/modules/README.md'), 'utf8');
  const recipe = /^surface_diff\(\) \{\n[\s\S]*?\n\}\n/m.exec(readme)?.[0] ?? '';

  const STUBS: Record<string, string> = {
    // `git status --porcelain` prints STUB_DIRTY; a switch is logged; the rest succeeds
    git: `#!/bin/bash
echo "git $*" >> "$STUB_LOG"
if [ "$1 $2" = "switch $STUB_FAIL_SWITCH" ]; then exit 1; fi
case "$1" in
  status) printf '%s' "$STUB_DIRTY" ;;
  merge-base) echo base0000 ;;
esac
exit 0
`,
    // the Nth install fails when STUB_FAIL_INSTALL is N; an export writes its --out directory unless STUB_FAIL_EXPORT is its ordinal
    pnpm: `#!/bin/bash
echo "pnpm $*" >> "$STUB_LOG"
if [ "$1" = install ]; then
  n=$(grep -c '^pnpm install' "$STUB_LOG")
  if [ "$n" = "$STUB_FAIL_INSTALL" ]; then echo "ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY"; exit 1; fi
  exit 0
fi
n=$(grep -c '^pnpm -s modules:surface' "$STUB_LOG")
if [ "$n" = "$STUB_FAIL_EXPORT" ]; then exit 1; fi
mkdir -p "$4"
exit 0
`,
    diff: `#!/bin/bash
echo "diff $*" >> "$STUB_LOG"
exit "$STUB_DIFF_EXIT"
`,
  };

  // `left` is what the run leaves in its own TMPDIR, where `mktemp -d` makes the recipe's directory (#7899)
  const run = (env: Record<string, string> = {}): { status: number | null; out: string; calls: string[]; left: string[] } => {
    const dir = mkdtempSync(join(tmpdir(), 'recipe-stub-'));
    try {
      mkdirSync(join(dir, 'bin'));
      const tmp = join(dir, 'tmp');
      mkdirSync(tmp);
      for (const [name, body] of Object.entries(STUBS)) writeFileSync(join(dir, 'bin', name), body, { mode: 0o755 });
      writeFileSync(join(dir, 'recipe.sh'), recipe);
      const log = join(dir, 'calls.log');
      writeFileSync(log, '');
      const r = spawnSync('bash', ['-c', 'source "$RECIPE"; surface_diff'], {
        encoding: 'utf8',
        timeout: 30_000,
        killSignal: 'SIGKILL',
        env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, RECIPE: join(dir, 'recipe.sh'), STUB_LOG: log, TMPDIR: tmp, STUB_FAIL_SWITCH: '', STUB_DIRTY: '', STUB_DIFF_EXIT: '0', STUB_FAIL_INSTALL: '', STUB_FAIL_EXPORT: '', ...env },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean), left: readdirSync(tmp).map((n) => join(tmp, n)) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // the calls of a run that gets as far as the diff, in order, with the --out directory of an export reduced to its last name
  const shape = (calls: string[]): string[] => calls.map((c) => c.replace(/--out \S*\/(base|branch)$/, '--out …/$1').replace(/^diff -r \S*\/base \S*\/branch$/, 'diff base branch'));

  it('is found in the README', () => {
    expect(recipe).not.toBe('');
  });

  it('installs on each side before its export, switches back between them, and compares the two exports', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(shape(r.calls)).toEqual([
      'git status --porcelain',
      'git fetch origin main',
      'git merge-base origin/main HEAD',
      'git switch --detach base0000',
      'pnpm install --frozen-lockfile',
      'pnpm -s modules:surface --out …/base',
      'git switch -',
      'pnpm install --frozen-lockfile',
      'pnpm -s modules:surface --out …/branch',
      'diff base branch',
    ]);
    expect(r.out).toContain('surface unchanged');
  });

  it('writes both exports into a directory of its own (not a fixed path) and names it when the surface changed', () => {
    const r = run({ STUB_DIFF_EXIT: '1' });
    expect(r.status).toBe(0);
    const out = r.calls.filter((c) => c.startsWith('pnpm -s modules:surface')).map((c) => c.split('--out ')[1]!);
    expect(out).toHaveLength(2);
    expect(out[0]).not.toMatch(/^\/tmp\/surface-/);
    expect(out[0]!.replace(/base$/, '')).toBe(out[1]!.replace(/branch$/, ''));
    expect(r.out).toContain('surface CHANGED');
    expect(r.out).toContain(out[0]!.replace(/\/base$/, ''));
  });

  it('reports a diff that failed as a failure, not as CHANGED', () => {
    const r = run({ STUB_DIFF_EXIT: '2' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('diff failed (exit 2)');
    expect(r.out).not.toContain('surface CHANGED');
    expect(r.out).not.toContain('surface unchanged');
  });

  it.each([
    ['an install', { STUB_FAIL_INSTALL: '1' }, 'install'],
    ['an export', { STUB_FAIL_EXPORT: '1' }, 'export'],
  ])('%s that fails on the base side switches back, names the side and the cause, and says to install on the branch', (_name, env, what) => {
    const r = run(env);
    expect(r.status).not.toBe(0);
    expect(r.calls.at(-1)).toBe('git switch -');
    expect(r.calls.filter((c) => c.startsWith('pnpm -s modules:surface'))).toHaveLength(what === 'export' ? 1 : 0);
    expect(r.out).toContain(`the ${what} on the BASE side failed`);
    expect(r.out).toContain('run pnpm install here');
    expect(r.calls.some((c) => c.startsWith('diff'))).toBe(false);
  });

  it('an install that fails on the branch side is named and stops before the export', () => {
    const r = run({ STUB_FAIL_INSTALL: '2' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('the install on the BRANCH side failed');
    expect(r.calls.filter((c) => c.startsWith('pnpm -s modules:surface'))).toHaveLength(1);
    expect(r.calls.some((c) => c.startsWith('diff'))).toBe(false);
  });

  it('removes its temporary directory when the surface is unchanged (#7899)', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.left).toEqual([]);
  });

  it.each([
    ['a changed surface', { STUB_DIFF_EXIT: '1' }],
    ['a diff that failed', { STUB_DIFF_EXIT: '2' }],
    ['a base-side install that failed', { STUB_FAIL_INSTALL: '1' }],
    ['a branch-side install that failed', { STUB_FAIL_INSTALL: '2' }],
    ['a branch-side export that failed', { STUB_FAIL_EXPORT: '2' }],
    ['a switch back that failed', { STUB_FAIL_SWITCH: '-' }],
  ])('keeps the directory after %s and says how to delete it (#7899)', (_name, env) => {
    const r = run(env);
    expect(r.left).toHaveLength(1);
    expect(r.out).toContain(`rm -rf '${r.left[0]}'`);
  });

  it('leaves no directory behind when it cannot leave the branch (#7899)', () => {
    const r = run({ STUB_FAIL_SWITCH: '--detach' });
    expect(r.status).not.toBe(0);
    expect(r.left).toEqual([]);
  });

  it('refuses uncommitted changes before touching anything', () => {
    const r = run({ STUB_DIRTY: '?? new.ts' });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('commit or set aside your changes first');
    expect(r.calls).toEqual(['git status --porcelain']);
  });
});
