/**
 * #6865 (#6153): the surface export. Pins that the command reads the live MCP registry (a tool registered on a server
 * shows up), that two runs print the same bytes, and the small pure helpers. It does not pin the surface itself: the
 * tool golden (`src/modules/platform/mcp/server.sharedToolShapes2260.test.ts`) and the SDL checks do that.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import { SURFACE_PRINCIPALS, buildMcpServer, collectSurface, mcpToolList, outDirOf, sortedSdl, stableJson } from './export-surface.js';

const PROBE = 'hadron_surface_probe_6865';

describe('#6865 pnpm modules:surface', () => {
  it('writes the three files, and a second run gives the same bytes', async () => {
    const first = await collectSurface();
    const second = await collectSurface();
    expect(Object.keys(first).sort()).toEqual(['auth-v1.sdl', 'graphql.sdl', 'mcp-tools.json']);
    expect(second).toEqual(first);
    // Both schema files are schemas, and auth's own endpoint is a part of the whole.
    expect(buildSchema(first['graphql.sdl']).getQueryType()).toBeTruthy();
    expect(buildSchema(first['auth-v1.sdl']).getQueryType()).toBeTruthy();
    expect(first['auth-v1.sdl'].length).toBeLessThan(first['graphql.sdl'].length);
    const tools = JSON.parse(first['mcp-tools.json']) as Record<string, Array<{ name: string }>>;
    expect(Object.keys(tools).sort()).toEqual(Object.keys(SURFACE_PRINCIPALS).sort());
    for (const list of Object.values(tools)) {
      expect(list.length).toBeGreaterThan(50);
      expect(list.map((tool) => tool.name)).toEqual(list.map((tool) => tool.name).sort());
    }
  });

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
    for (const principal of Object.keys(SURFACE_PRINCIPALS)) {
      expect(plain[principal].some((tool) => tool.name === PROBE)).toBe(false);
      const added = probed[principal].filter((tool) => !plain[principal].some((before) => before.name === tool.name));
      expect(added.map((tool) => [tool.name, tool.description])).toEqual([[PROBE, 'A tool only this test registers.']]);
      expect(probed[principal]).toHaveLength(plain[principal].length + 1);
    }
  });

  it('lists a tool with its name, description, input schema and annotations, sorted by name', async () => {
    const list = await mcpToolList(buildMcpServer(SURFACE_PRINCIPALS.user));
    const info = list.find((tool) => tool.name === 'hadron_server_info');
    expect(info).toBeDefined();
    expect(Object.keys(info!).sort()).toEqual(['annotations', 'description', 'inputSchema', 'name']);
    expect(typeof info!.description).toBe('string');
    expect(info!.inputSchema).toMatchObject({ type: 'object' });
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
  });

  it('takes the directory after --out, and nothing else as one', () => {
    expect(outDirOf(['--out', '/tmp/x'])).toBe('/tmp/x');
    expect(outDirOf(['--verbose', '--out', 'rel/dir'])).toBe('rel/dir');
    expect(outDirOf([])).toBeNull();
    expect(outDirOf(['--out'])).toBeNull();
    expect(outDirOf(['--out', '--other'])).toBeNull();
  });
});
