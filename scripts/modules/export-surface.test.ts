/**
 * #6865 (#6153): the surface export. Pins that the command reads the live MCP registry (a tool registered on a server
 * shows up) and keeps every field of a tool, that it lists the tools the tool golden pins for the same principals,
 * that it runs as a command with an empty environment and no database, that two runs print the same bytes, and the
 * small pure helpers. It does not pin the surface itself: the tool golden
 * (`src/modules/platform/mcp/server.sharedToolShapes2260.test.ts`) and the SDL checks do that.
 */
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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

describe('#6865 pnpm modules:surface', () => {
  it('writes the three files, and a second run gives the same bytes', async () => {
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
  });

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
  });

  it('lists a tool with its name, description and input schema, sorted by name', async () => {
    const list = (await mcpToolList(buildMcpServer(MCP_SURFACE_PRINCIPALS.user))) as Array<Record<string, unknown>>;
    expect(list.map((tool) => tool.name)).toEqual(list.map((tool) => tool.name).sort());
    const info = list.find((tool) => tool.name === 'hadron_server_info');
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

// #7548: the README's `surface_diff` recipe is a shell function people paste; these pins read it as text, so a later edit cannot drop a step unseen.
describe('#7548 the README surface_diff recipe', () => {
  const readme = readFileSync(join(REPO, 'scripts/modules/README.md'), 'utf8');
  const recipe = /^surface_diff\(\) \{\n[\s\S]*?\n\}\n/m.exec(readme)?.[0] ?? '';

  it('installs after each switch, so a branch that changes the lockfile exports with its own dependencies', () => {
    expect(recipe).not.toBe('');
    const lines = recipe.split('\n');
    const at = (match: (l: string) => boolean): number => {
      const i = lines.findIndex(match);
      expect(i, 'a line of the recipe is missing').toBeGreaterThanOrEqual(0);
      return i;
    };
    const installs = lines.filter((l) => l.includes('pnpm install --frozen-lockfile'));
    expect(installs).toHaveLength(2);
    for (const l of installs) expect(l).toMatch(/pnpm install --frozen-lockfile --silent && pnpm -s modules:surface/);
    // the first install is on the base side (after the detach), the second on the branch (after switching back), each before its export
    const detach = at((l) => l.includes('git switch --detach'));
    const back = at((l) => /^\s*git switch - \|\| return 1$/.test(l));
    const base = at((l) => l === installs[0]);
    const branch = at((l) => l === installs[1]);
    expect(detach).toBeLessThan(base);
    expect(base).toBeLessThan(back);
    expect(back).toBeLessThan(branch);
    // a base failure still switches back before it returns
    expect(back).toBeLessThan(at((l) => l.includes('the base install or export failed')));
  });

  it('reports diff exit 0 as unchanged, 1 as CHANGED and anything else as a failure, not as CHANGED', () => {
    expect(recipe).toMatch(/0\) echo "surface unchanged"/);
    expect(recipe).toMatch(/1\) echo "surface CHANGED/);
    expect(recipe).toMatch(/\*\) echo "diff failed \(exit \$d\)[^"]*"; return 1/);
    expect(recipe).not.toMatch(/&& echo "surface unchanged" \|\|/);
  });
});
