/**
 * hadron-server#7385 F13 — `FindNodesArgs.excludeSubtrees`, `declareUnindexedScope` and `excludeNodeTypes` are internal:
 * the server-owned chat turn sets them (hrn:node:hadronmemory.com:specs:cor:cht:020:01) and a caller never does. This pins
 * that no GraphQL, MCP or REST surface can carry them: they are in no SDL, no MCP tool input schema, and the only source
 * files that name them are the three that define and read them and the one caller.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createMcpServerInstance } from '../mcp/server.js';

const INTERNAL = ['excludeSubtrees', 'declareUnindexedScope', 'excludeNodeTypes'];
const SRC = join(import.meta.dirname, '..', '..');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== 'generated') sources(path, out); continue; }
    if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.includes('.test.')) out.push(path);
  }
  return out;
}

describe('#7385 F13: the internal findNodes arguments reach no outside surface', () => {
  it('no SDL declares them', () => {
    const text = typeof typeDefs === 'string' ? typeDefs : JSON.stringify(typeDefs);
    for (const name of INTERNAL) expect(text, name).not.toContain(name);
  });

  it('no MCP tool takes them as an argument, at any depth', () => {
    const server: any = (createMcpServerInstance as any)({ userId: 'x', roles: ['ADMIN'], clientId: 'user:x' }, () => undefined, null, {}); // eslint-disable-line @typescript-eslint/no-explicit-any
    const tools = Object.entries<any>(server._registeredTools); // eslint-disable-line @typescript-eslint/no-explicit-any
    // Not vacuous: the registry is read, and the walk finds the arguments it is looking at.
    expect(tools.length).toBeGreaterThan(20);
    const keysOf = (z: any, out = new Set<string>(), depth = 0): Set<string> => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const def = z?._def ?? z?.def;
      const shape = typeof def?.shape === 'function' ? def.shape() : def?.shape;
      if (shape && depth < 6) for (const [k, v] of Object.entries<any>(shape)) { out.add(k); keysOf(v, out, depth + 1); } // eslint-disable-line @typescript-eslint/no-explicit-any
      const inner = [def?.element, def?.innerType, def?.schema].find((x) => x && typeof x === 'object');
      if (inner && depth < 6) keysOf(inner, out, depth + 1);
      return out;
    };
    const all = new Set<string>();
    for (const [tool, t] of tools) {
      const root = t.inputSchema?.shape ?? t.inputSchema ?? {};
      const keys = new Set<string>();
      for (const [k, v] of Object.entries<any>(root)) { keys.add(k); keysOf(v, keys); } // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const k of keys) all.add(k);
      for (const name of INTERNAL) expect([...keys], `${tool}.${name}`).not.toContain(name);
    }
    expect(all.has('query')).toBe(true);
    expect(all.has('memoryUrn')).toBe(true);
  });

  it('only the search that defines and reads them, and the chat turn that sets them, name them in source', () => {
    const named = sources(SRC)
      .filter((file) => INTERNAL.some((name) => readFileSync(file, 'utf8').includes(name)))
      .map((file) => relative(SRC, file))
      .sort();
    expect(named).toEqual([
      'modules/core/api/graphql/schema/resolvers.query.node.ts',
      'modules/core/lib/retrieval/postgres.ts',
      'modules/core/lib/retrieval/provider.ts',
      'modules/platform/lib/chatRetrieval.ts',
    ]);
  });
});
