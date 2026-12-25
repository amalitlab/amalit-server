/**
 * #7459 (cor:api:140:01, ruling #5225): a NUL byte or a lone UTF-16 surrogate in a URN argument of ANY MCP tool is a malformed
 * reference. It answers a typed refusal (`[bad_user_input]` text and `structuredContent.error.code` URN_NOT_QUALIFIED) before
 * the tool reads anything, never `INTERNAL_SERVER_ERROR`, and the refusal quotes nothing the caller sent. One check at the tool
 * boundary (`withToolErrorBoundary`), so these tests sample tools and arguments instead of naming each handler.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createMcpServerInstance, createTestableMcpServer } from '../mcp/server.js';
import { withToolErrorBoundary } from '../../modules/core/mcp/toolError.js';
import { isUrnArgumentName, malformedUrnArgument } from '../../modules/core/mcp/urnArgumentGate.js';

type ToolResult = { content: Array<{ text: string }>; isError?: boolean; structuredContent?: { error?: { code?: string; message?: string } } };

let userId: string;
const mcp = () => createTestableMcpServer({ workerCredential: null, userId, roles: ['ADMIN'], clientId: `user:${userId}` });
const call = (tool: string, args: Record<string, unknown>) => mcp().callTool(tool, args) as Promise<ToolResult>;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme.com' } });
  await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'acme.com:gates', name: 'gates', class: 'knowledge', visibility: 'ORGANIZATION' } });
  userId = (await db.user.create({ data: { githubId: 7459001, githubUsername: 'urn-gate', handle: 'urn-gate', roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
});

// The two values the issue names, each placed inside an otherwise well-formed URN of the argument's own kind.
const BAD = [['a NUL byte', '\u0000'], ['a lone high surrogate', '\ud800'], ['a lone low surrogate', '\udc00']] as const;
const URN_OF = {
  mem: (bad: string) => `hrn:mem:acme.com:gates${bad}`,
  node: (bad: string) => `hrn:node:acme.com:gates:a${bad}b`,
  org: (bad: string) => `acme${bad}.com`,
  app: (bad: string) => `hrn:app:acme.com:site${bad}`,
};

/** [tool, arguments with `$` where the bad URN goes, the kind of URN that argument takes, the sampled argument's name] */
const SAMPLES: Array<[tool: string, args: Record<string, unknown>, kind: keyof typeof URN_OF, arg: string]> = [
  ['amalit_match_paths', { memoryUrn: '$', paths: ['a.dart'] }, 'mem', 'memoryUrn'],
  ['amalit_match_paths', { memoryUrn: 'hrn:mem:acme.com:gates', paths: ['a.dart'], parentRel: '$' }, 'node', 'parentRel'],
  ['amalit_find_nodes', { memoryUrn: '$', query: 'x' }, 'mem', 'memoryUrn'],
  ['amalit_list_nodes', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['amalit_validate', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['amalit_sync_graph', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['amalit_set_active_memory', { memoryUrn: '$' }, 'mem', 'memoryUrn'],
  ['amalit_set_active_app', { app: '$' }, 'app', 'app'],
  ['amalit_set_active_org', { org: '$' }, 'org', 'org'],
  ['amalit_create_edge', { sourceUrn: '$', targetUrn: 'hrn:node:acme.com:gates:b', name: 'documents' }, 'node', 'sourceUrn'],
  ['amalit_create_edge', { sourceUrn: 'hrn:node:acme.com:gates:a', targetUrn: '$', name: 'documents' }, 'node', 'targetUrn'],
  ['amalit_move_node', { urn: 'hrn:node:acme.com:gates:a', targetUrn: '$' }, 'node', 'targetUrn'],
  ['amalit_update_nodes', { urns: ['hrn:node:acme.com:gates:a', '$'], reason: 'r', nodeType: 'info' }, 'node', 'urns'],
  ['amalit_get_nodes', { refs: ['$'] }, 'node', 'refs'],
  ['amalit_run_task', { memory: '$' }, 'mem', 'memory'],
  ['amalit_list_questions', { assigneeId: '$' }, 'node', 'assigneeId'],
  ['amalit_get_next_node', { parent: 'hrn:node:acme.com:gates:a', current: '$' }, 'node', 'current'],
  ['amalit_update_node', { urn: 'hrn:node:acme.com:gates:a', reason: 'r', removeEdges: ['$'] }, 'node', 'removeEdges'],
  // One level down, where a URN sits inside an object the tool declares.
  ['amalit_update_node', { urn: 'hrn:node:acme.com:gates:a', reason: 'r', addEdges: [{ targetUrn: '$', name: 'documents' }] }, 'node', 'addEdges.targetUrn'],
  ['amalit_update_node', { urn: 'hrn:node:acme.com:gates:a', reason: 'r', install: { app: '$', agent: 'x' } }, 'app', 'install.app'],
  // The question tools' references sit two levels down, as `{ node }` items.
  ['amalit_ask_question', { blocks: [{ node: '$' }] }, 'node', 'blocks.node'],
  ['amalit_ask_question', { sources: [{ node: '$' }] }, 'node', 'sources.node'],
];

describe('#7459 a malformed URN argument answers a typed refusal, on every MCP tool', () => {
  for (const [what, bad] of BAD) {
    it.each(SAMPLES)(`${what} in %s %j`, async (tool, args, kind, arg) => {
      const value = URN_OF[kind](bad);
      const filled = JSON.parse(JSON.stringify(args).replaceAll('"$"', JSON.stringify(value)));
      const res = await call(tool, filled);
      const text = res.content[0].text;
      expect(res.isError, text).toBe(true);
      expect(text).toMatch(/^\[bad_user_input\] /);
      // The refusal names the argument that was bad, not another one.
      expect(text).toContain(`\`${arg}\``);
      expect(text).not.toContain('INTERNAL_SERVER_ERROR');
      expect(res.structuredContent?.error?.code).toBe('URN_NOT_QUALIFIED');
      // Nothing the caller sent comes back: not the bad character, nor any part of the URN around it.
      const wire = JSON.stringify(res);
      expect(wire).not.toContain(bad);
      expect(wire).not.toContain(JSON.stringify(bad).slice(1, -1));
      for (const part of ['gates', 'acme', 'site']) expect(wire, part).not.toContain(part);
    });
  }

  it('a container nested deeper than the limit is left to the tool and never overflows the stack', () => {
    let deep: Record<string, unknown> = { targetUrn: 'a\u0000' };
    for (let i = 0; i < 100_000; i++) deep = { install: deep };
    expect(malformedUrnArgument(deep)).toBeNull();
    expect(malformedUrnArgument({ install: { install: { targetUrn: 'a\u0000' } } })).toBe('install.install.targetUrn');
  });

  it('a caller-chosen key that is not identifier-shaped is never named', () => {
    expect(malformedUrnArgument({ install: { ['x\u0000Urn']: 'a' } })).toBeNull();
    expect(malformedUrnArgument({ install: { ['<script>' + 'x'.repeat(60) + 'Urn']: 'a\u0000' } })).toBe('install.a URN argument');
  });

  it('the tool never runs: the refusal comes from the boundary, before the callback', async () => {
    const callback = vi.fn();
    const guarded = withToolErrorBoundary('amalit_find_nodes', callback);
    const res = await guarded({ memoryUrn: 'hrn:mem:acme.com:gates\u0000', query: 'x' }, {}) as ToolResult;
    expect(res.isError).toBe(true);
    expect(callback).not.toHaveBeenCalled();
  });

  it('only URN arguments are judged here: the same character in free text keeps its own refusal', async () => {
    const callback = vi.fn(async () => ({ content: [{ type: 'text', text: 'ran' }] }));
    const guarded = withToolErrorBoundary('amalit_find_nodes', callback);
    await guarded({ memoryUrn: 'hrn:mem:acme.com:gates', query: 'x\u0000' }, {});
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('a valid surrogate pair (an emoji) is not a malformed URN: the normal not-found answers', async () => {
    const res = await call('amalit_find_nodes', { memoryUrn: 'hrn:mem:acme.com:gates\u{1F600}', query: 'x' });
    expect(res.content[0].text).toMatch(/^Memory not found or invalid/);
    expect(res.structuredContent?.error?.code).toBeUndefined();
  });

  it('a well-formed URN still reads', async () => {
    const res = await call('amalit_list_nodes', { memoryUrn: 'hrn:mem:acme.com:gates' });
    expect(res.isError).not.toBe(true);
  });

  // F1 of the blind seat: the gate's name list is held to what the registered tools declare. An argument whose description
  // speaks of a URN has to be judged by the gate or named here as not a reference, so a new tool fails this until it is placed.
  const NOT_A_REFERENCE: Record<string, string> = {
    granularity: 'a search mode, whose description mentions nodes by URN',
    loc: 'an edge or node loc, a path that is not a URN',
    name: 'a display name whose slug becomes a URN tail',
    overwrite: 'a flag',
    query: 'search text, which may be a URN or free text and has the search tool\'s own handling',
    recursive: 'a flag',
    edgeIds: 'edge ids',
    task: 'the authoredWith claim, whose own NUL refusal is #7267\'s',
  };
  const URN_IN_PROSE = /\burns?\b|hrn:/i;
  type Def = { description?: string; innerType?: unknown; schema?: unknown; type?: unknown; element?: unknown; shape?: unknown; options?: unknown; items?: unknown; getter?: unknown };
  type Walker = { description?: string; _def?: Def; def?: unknown };
  type Found = { tool: string; path: string[]; /** #7483: whether the argument is an object (or a list of objects): only that can hold references. */ isObject: boolean };
  const defOf = (z: Walker): Def | undefined => (z?._def ?? (z as { def?: Def })?.def) as Def | undefined;
  /** What a node is once its wrappers are off: an optional, a default, a list's item, a one-sided lazy. A union is an object only if every option is. */
  function isObjectSchema(z: Walker | undefined, depth = 0): boolean {
    const def = defOf(z as Walker);
    if (!def || depth > 20) return false;
    if (def.shape) return true;
    if (Array.isArray(def.options)) return def.options.length > 0 && (def.options as Walker[]).every((o) => isObjectSchema(o, depth + 1));
    if (typeof def.getter === 'function') return isObjectSchema((def.getter as () => Walker)(), depth + 1);
    const inner = [def.element, def.innerType, def.schema].find((x) => x !== null && typeof x === 'object') as Walker | undefined;
    return inner ? isObjectSchema(inner, depth + 1) : false;
  }
  /** Every schema node whose description speaks of a URN, with the keys from the tool's top down to it. */
  function walkSchema(z: Walker, path: string[], tool: string, found: Found[], depth = 0) {
    const def = defOf(z);
    if (depth > 20) return;
    const text = String(z?.description ?? def?.description ?? '');
    if (URN_IN_PROSE.test(text)) found.push({ tool, path, isObject: isObjectSchema(z) });
    const shape = typeof def?.shape === 'function' ? (def.shape as () => Record<string, Walker>)() : def?.shape as Record<string, Walker> | undefined;
    if (shape) for (const [k, v] of Object.entries(shape)) walkSchema(v, [...path, k], tool, found, depth + 1);
    // #7483: a union's options, a tuple's items and a lazy schema's target hold arguments too.
    if (Array.isArray(def?.options)) for (const o of def.options as Walker[]) walkSchema(o, path, tool, found, depth + 1);
    if (Array.isArray(def?.items)) for (const o of def.items as Walker[]) walkSchema(o, path, tool, found, depth + 1);
    if (typeof def?.getter === 'function') walkSchema((def.getter as () => Walker)(), path, tool, found, depth + 1);
    // An array's items (`element`) first: on Zod 4 `type` is the kind's name, a string, and would hide them.
    const inner = [def?.element, def?.innerType, def?.schema, def?.type].find((x) => x !== null && typeof x === 'object') as Walker | undefined;
    if (!shape && inner && typeof inner === 'object') walkSchema(inner, path, tool, found, depth + 1);
  }
  /** `{ a: { b: { c: bad } } }` for the path a.b.c: what a caller sends, as far as the gate can tell (a list item is read as its object). */
  const nest = (path: string[], leaf: unknown): Record<string, unknown> => path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), leaf) as Record<string, unknown>;

  /** The arguments that speak of a URN, that the gate does not reach, and that are not named as not a reference. */
  function unplacedOf(found: Found[]): string[] {
    return found
      .filter((f) => !(f.path.at(-1)! in NOT_A_REFERENCE) && malformedUrnArgument(nest(f.path, 'a\u0000')) === null
        // A container (install, instruction) holds the references and is not one: it counts when it IS an object (#7483: a string
        // named like a container is not excused) and a URN-named field put under it, at its full path, is refused (so every key
        // above it is read and it is a container the gate descends into).
        && !(f.isObject && malformedUrnArgument(nest([...f.path, 'urn'], 'a\u0000')) !== null))
      .map((f) => `${f.tool}.${f.path.join('.')}`);
  }
  const walkTool = (tool: string, shape: Record<string, Walker>) => {
    const found: Found[] = [];
    for (const [arg, z] of Object.entries(shape)) walkSchema(z, [arg], tool, found);
    return found;
  };

  // #7483: the schema walk excuses a container only when the argument is an object (or a list of objects).
  it('#7483: a STRING argument named like a container is not excused, an object of the same name is', () => {
    for (const name of ['install', 'edges', 'addEdges', 'instruction', 'input', 'blocks', 'sources', 'specsTouched', 'specsMustChange']) {
      const asString = walkTool('t', { [name]: z.string().describe('the URN of the thing') });
      expect(unplacedOf(asString), `${name} as a string`).toEqual([`t.${name}`]);
      const asOptionalString = walkTool('t', { [name]: z.string().optional().describe('the URN of the thing') });
      expect(unplacedOf(asOptionalString), `${name} as an optional string`).toEqual([`t.${name}`]);
      const asObject = walkTool('t', { [name]: z.object({ urn: z.string() }).describe('the URN of the thing') });
      expect(unplacedOf(asObject), `${name} as an object`).toEqual([]);
      const asList = walkTool('t', { [name]: z.array(z.object({ urn: z.string() })).describe('the URN of the thing') });
      expect(unplacedOf(asList), `${name} as a list of objects`).toEqual([]);
    }
  });

  it('#7483: the walk reaches a URN argument inside a union, a tuple and a lazy schema', () => {
    const inUnion = walkTool('t', { either: z.union([z.string(), z.object({ node: z.string().describe('the node URN') })]) });
    expect(inUnion.map((f) => f.path.join('.'))).toEqual(['either.node']);
    const inTuple = walkTool('t', { pair: z.tuple([z.string(), z.object({ node: z.string().describe('the node URN') })]) });
    expect(inTuple.map((f) => f.path.join('.'))).toEqual(['pair.node']);
    const inLazy = walkTool('t', { later: z.lazy(() => z.object({ node: z.string().describe('the node URN') })) });
    expect(inLazy.map((f) => f.path.join('.'))).toEqual(['later.node']);
  });

  it('every registered argument that speaks of a URN is reached and judged by the gate from the top, or named as not a reference', () => {
    const server = (createMcpServerInstance as unknown as (...a: unknown[]) => { _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, Walker> } & Record<string, Walker> }> })(
      { userId: 'x', roles: ['ADMIN'], clientId: 'user:x' }, () => undefined, null, {},
    );
    const found: Found[] = [];
    for (const [tool, t] of Object.entries(server._registeredTools)) {
      const shape = (t.inputSchema?.shape ?? t.inputSchema ?? {}) as Record<string, Walker>;
      for (const [arg, z] of Object.entries(shape)) walkSchema(z, [arg], tool, found);
    }
    expect(found.length, 'the walk reads the tools').toBeGreaterThan(50);
    // Reached, not only named: a value with a NUL sent at the argument's full path has to be refused by the gate.
    const unplaced = unplacedOf(found);
    expect(unplaced, 'arguments that speak of a URN, that the gate does not reach, and that are not named as not a reference').toEqual([]);
    // The allowlist holds nothing the gate already judges, and nothing that no tool declares any more.
    for (const name of Object.keys(NOT_A_REFERENCE)) {
      expect(isUrnArgumentName(name), name).toBe(false);
      expect(found.some((f) => f.path.at(-1) === name), `${name} is still declared`).toBe(true);
    }
  });
});
