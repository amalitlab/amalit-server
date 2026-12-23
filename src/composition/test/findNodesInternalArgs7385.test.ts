/**
 * hadron-server#7385 F13 — `FindNodesArgs.excludeSubtrees`, `declareUnindexedScope` and `excludeNodeTypes` are internal:
 * the server-owned chat turn sets them (hrn:node:hadronmemory.com:specs:cor:cht:020:01) and a caller never does. This pins
 * that no GraphQL, MCP or REST surface can carry them: they are in no SDL, no MCP tool input schema, and the only source
 * files that name them are the three that define and read them and the one caller.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createMcpServerInstance } from '../mcp/server.js';

const INTERNAL = ['excludeSubtrees', 'declareUnindexedScope', 'excludeNodeTypes'];
const SRC = join(import.meta.dirname, '..', '..');


/**
 * Every object key reachable in a Zod schema, through every wrapper: object shapes, arrays, tuples, optional, nullable,
 * default, pipes, unions, intersections, records, maps, catchalls and lazy schemas. No depth cap: a visited set stops a cycle.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function argumentNames(schema: any, out = new Set<string>(), seen = new Set<unknown>()): Set<string> {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return out;
  seen.add(schema);
  const def = schema._def ?? schema.def;
  if (!def) return out;
  const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (shape) for (const [k, v] of Object.entries<any>(shape)) { out.add(k); argumentNames(v, out, seen); }
  const children = [
    def.element, def.innerType, def.schema, def.in, def.out, def.left, def.right, def.keyType, def.valueType, def.rest, def.catchall,
    typeof def.getter === 'function' ? def.getter() : undefined,
    ...(Array.isArray(def.options) ? def.options : []),
    ...(Array.isArray(def.items) ? def.items : []),
  ];
  for (const child of children) argumentNames(child, out, seen);
  return out;
}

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
    const all = new Set<string>();
    for (const [tool, t] of tools) {
      const root = t.inputSchema?.shape ?? t.inputSchema ?? {};
      const keys = new Set<string>();
      for (const [k, v] of Object.entries<any>(root)) { keys.add(k); argumentNames(v, keys); } // eslint-disable-line @typescript-eslint/no-explicit-any
      for (const k of keys) all.add(k);
      for (const name of INTERNAL) expect([...keys], `${tool}.${name}`).not.toContain(name);
    }
    expect(all.has('query')).toBe(true);
    expect(all.has('memoryUrn')).toBe(true);
  });

  it('the walk reaches an argument hidden behind every kind of wrapper (a control, so the pin above cannot pass by not looking)', () => {
    const hidden = (name: string) => z.object({ [name]: z.string() });
    const schema = z.object({
      array: z.array(hidden('inArray')),
      tuple: z.tuple([hidden('inTuple')]),
      optional: hidden('inOptional').optional(),
      nullable: hidden('inNullable').nullable(),
      defaulted: hidden('inDefault').default({ inDefault: 'x' }),
      union: z.union([z.string(), hidden('inUnion')]),
      intersection: z.intersection(hidden('inLeft'), hidden('inRight')),
      record: z.record(z.string(), hidden('inRecord')),
      pipeIn: hidden('inPipeIn').pipe(z.transform((v) => v)),
      pipeOut: z.string().pipe(hidden('inPipeOut') as never), // the types do not allow an object after a string; only the walk matters here
      map: z.map(hidden('inMapKey'), hidden('inMapValue')),
      catchall: z.object({}).catchall(hidden('inCatchall')),
      lazy: z.lazy(() => hidden('inLazy')),
    });
    const found = argumentNames(schema);
    for (const name of ['inArray', 'inTuple', 'inOptional', 'inNullable', 'inDefault', 'inUnion', 'inLeft', 'inRight', 'inRecord', 'inPipeIn', 'inPipeOut', 'inMapKey', 'inMapValue', 'inCatchall', 'inLazy']) {
      expect([...found], name).toContain(name);
    }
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
