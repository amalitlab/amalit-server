/**
 * #8898 (rulings QAGD = b and QAHD = A): a NEW write refuses white space inside a loc at every door that writes a node,
 * an edge or a memory-ref loc, and a STORED loc that already holds white space stays readable and writable until its
 * rename (#8901). QAGD = b: new writes refuse white space in a loc, stored ones stay readable. QAHD = A: the stored ones
 * are rewritten by #8901, so until then they must keep taking edits.
 *
 * Part 1: one table of doors. Each is handed a loc with white space (inside it, and leading and trailing for the common
 * characters) and must refuse it, write no row (node or edge) and name no value it was given. Every door also takes a
 * loc WITHOUT white space as a control, so a door that refuses for another reason (a malformed argument) cannot pass.
 * An enumeration guard fails when a mutation that takes a loc or URN argument is in neither the table nor the
 * exclusion list, with the reason each exclusion needs no pin here.
 * Part 2: a stored spaced node is read through each read door, and is still UPDATED through the doors that address it
 * (by id, by memoryRef + loc, by URN, through MCP, by an importNode upsert). An update never gives a node a loc: its `data` block carries none and
 * its `where` holds `input.loc` as a predicate, so a loc that differs from the stored one finds no row.
 * Part 3: a stored loc that a move or a copy carries is kept (ruling A on the gate); an authored one still refuses.
 * Part 4: `splitNodeUrnTolerant` still decomposes a URN whose loc holds white space, and its retry on the text before a
 * `#` still recovers `foo #bar`. The library bump (#8836, urn-lib-js 0.2.0) changed that retry in the same PR, because the
 * library now refuses a trailing white space character (urn-lib-js#80): the retry splits the text without the trailing
 * white space and gives it back to the loc. Both expectations below held before and after the bump.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { buildASTSchema, parse, getNamedType, isInputObjectType, type GraphQLInputType } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { writeNodeCore } from '../../modules/core/api/graphql/schema/resolvers.mutation.node.js';
import { splitNodeUrnTolerant } from '../../modules/core/lib/splitNodeUrnTolerant.js';

type Resolver = (...args: unknown[]) => Promise<any>;
const Mutation = resolvers.Mutation as Record<string, Resolver>;
const Query = resolvers.Query as Record<string, Resolver>;
type GraphqlFailure = { message: string; extensions?: { code?: string } };
type McpResult = { isError?: boolean; content?: Array<{ text?: string }> };

// A marker no legitimate message would hold: if it comes back in an answer, the value was echoed.
const MARK = 'ZQ9X';
const WS_RE = /[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
// The characters urn-lib-js#80 lists, plus VT, FF and CR: each is white space to `\s` or to Unicode.
const INNER: Array<[string, string]> = [
  ['space', ' '], ['tab', '\t'], ['line feed', '\n'], ['carriage return', '\r'], ['vertical tab', '\v'], ['form feed', '\f'],
  ['next line', '\u0085'], ['no-break space', '\u00a0'], ['ogham space', '\u1680'], ['en quad', '\u2000'], ['em space', '\u2003'],
  ['hair space', '\u200a'], ['line separator', '\u2028'], ['paragraph separator', '\u2029'], ['narrow no-break space', '\u202f'],
  ['medium math space', '\u205f'], ['ideographic space', '\u3000'], ['byte order mark', '\ufeff'],
];
const EDGE_CHARS = INNER.filter(([k]) => ['space', 'tab', 'line feed', 'no-break space', 'line separator'].includes(k));
const SHAPES: Array<[string, string, (ws: string) => string]> = [
  ...INNER.map(([k, ws]): [string, string, (w: string) => string] => [`inside: ${k}`, ws, (w) => `${MARK}${w}b`]),
  ...EDGE_CHARS.map(([k, ws]): [string, string, (w: string) => string] => [`trailing: ${k}`, ws, (w) => `${MARK}b${w}`]),
  ...EDGE_CHARS.map(([k, ws]): [string, string, (w: string) => string] => [`leading: ${k}`, ws, (w) => `${w}${MARK}b`]),
];

let user: { id: string };
let org: { id: string; urn: string };
let mem: { id: string; urn: string };
let specMem: { id: string; urn: string };
let srcNode: { id: string };
let otherNode: { id: string };
let asset: { id: string };
let mcp: ReturnType<typeof createTestableMcpServer>;
let seq = 0;

const ctx = (): Context => ({ workerCredential: null, db, userId: user.id, roles: ['ADMIN'] });
const nodeUrn = (loc: string, m = mem) => `hrn:node:${m.urn}:${loc}`;
const uniq = (p: string) => `${p}-${++seq}`;
const makeNode = (loc: string, memoryId = mem.id) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `content of ${loc}` } });
const memoryRow = (suffix: string) =>
  db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${suffix}`, name: suffix, class: 'knowledge', visibility: 'ORGANIZATION' } });

/** Every node loc and edge loc that holds white space, as `table|memory|loc`, so a before and after can be compared. */
async function whiteSpaceLocs(): Promise<string[]> {
  const nodes = await db.node.findMany({ select: { memoryId: true, loc: true } });
  const edges = await db.edge.findMany({ select: { memoryId: true, loc: true } });
  return [
    ...nodes.filter((r) => WS_RE.test(r.loc)).map((r) => `node|${r.memoryId}|${r.loc}`),
    ...edges.filter((r) => r.loc && WS_RE.test(r.loc)).map((r) => `edge|${r.memoryId}|${r.loc}`),
  ].sort();
}

async function failureOf(run: () => Promise<unknown>): Promise<GraphqlFailure | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return e as GraphqlFailure;
  }
}

beforeAll(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'P', urn: 'doors8898.example' } });
  user = await db.user.create({ data: { githubId: 889898, githubUsername: 'doors8898', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  mem = await memoryRow('m');
  specMem = await memoryRow('s');
  srcNode = await makeNode('src');
  otherNode = await makeNode('other');
  asset = await db.asset.create({
    data: { id: generateId(), memoryId: mem.id, storageKey: `k-${generateId()}`, filename: 'plan.pdf', mimeType: 'application/pdf', sizeBytes: 3, scanStatus: 'CLEAN' },
  });
  mcp = createTestableMcpServer({ workerCredential: null, userId: user.id, roles: ['ADMIN'], clientId: `user:${user.id}` });
});

/**
 * A GraphQL door that takes a whole URN meets the URN layer first for some white space characters, and that answer
 * (`URN "…" …`) is the URN layer's, not the loc check's: for those the pin is a typed refusal and no row. `update` doors
 * have no control: their loc names a node that exists, and part 2 covers the stored one. A `trims` door removes leading
 * and trailing white space before it checks (it writes the clean loc), so for those two shapes the pin is that no row
 * with white space is written and nothing crashes; white space INSIDE the loc still refuses there.
 */
type Door = { name: string; mutation?: string; urnText?: true; update?: true; trims?: true; run: (loc: string) => Promise<unknown> };

const graphqlDoors: Door[] = [
  { name: 'createNode', mutation: 'createNode', run: (l) => Mutation.createNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { name: 'createSpecNode', mutation: 'createSpecNode', run: (l) => Mutation.createSpecNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { name: 'createReviewNode', mutation: 'createReviewNode', run: (l) => Mutation.createReviewNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { name: 'createTaskNode', mutation: 'createTaskNode', run: (l) => Mutation.createTaskNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  { name: 'updateNode (memoryRef + a loc no node holds)', mutation: 'updateNode', update: true, run: (l) => Mutation.updateNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x' } }, ctx()) },
  {
    name: 'moveNode (targetUrn)', mutation: 'moveNode', urnText: true,
    run: async (l) => Mutation.moveNode({}, { sourceRef: (await makeNode(uniq('mv'))).id, targetUrn: nodeUrn(l) }, ctx()),
  },
  { name: 'cloneNode (targetUrn)', mutation: 'cloneNode', urnText: true, run: (l) => Mutation.cloneNode({}, { sourceRef: srcNode.id, targetUrn: nodeUrn(l) }, ctx()) },
  { name: 'importNode (loc)', mutation: 'importNode', run: (l) => Mutation.importNode({}, { input: { memoryRef: mem.urn, loc: l, name: 'x', content: 'c', contentType: 'text/markdown' } }, ctx()) },
  { name: 'importNode (nodeUrn)', mutation: 'importNode', urnText: true, run: (l) => Mutation.importNode({}, { input: { nodeUrn: nodeUrn(l), name: 'x', content: 'c', contentType: 'text/markdown' } }, ctx()) },
  { name: 'createAssetReferenceNode (nodeUrn)', mutation: 'createAssetReferenceNode', urnText: true, run: (l) => Mutation.createAssetReferenceNode({}, { input: { assetRef: asset.id, nodeUrn: nodeUrn(l) } }, ctx()) },
  { name: 'reserveSpecCitation', mutation: 'reserveSpecCitation', run: (l) => Mutation.reserveSpecCitation({}, { memoryRef: specMem.urn, loc: l, name: 'x' }, ctx()) },
  {
    name: 'renumberSpec (toLoc)', mutation: 'renumberSpec',
    run: async (l) => Mutation.renumberSpec({}, { memoryRef: mem.urn, fromLoc: (await makeNode(uniq('rn'))).loc, toLoc: l, dryRun: false }, ctx()),
  },
  { name: 'createObject (type)', trims: true, run: (l) => Mutation.createObject({}, { memoryRef: mem.urn, type: l, fields: { a: 1 } }, ctx()) },
  { name: 'createObject (key)', trims: true, run: (l) => Mutation.createObject({}, { memoryRef: mem.urn, type: 'widgets', key: l, fields: { a: 1 } }, ctx()) },
  { name: 'createChannel', mutation: 'createChannel', trims: true, run: (l) => Mutation.createChannel({}, { input: { memoryRef: mem.id, loc: l, name: 'x' } }, ctx()) },
  { name: 'createEdge (edge loc)', mutation: 'createEdge', run: (l) => Mutation.createEdge({}, { sourceRef: srcNode.id, targetRef: otherNode.id, loc: l }, ctx()) },
  {
    name: 'updateEdge (edge loc)', mutation: 'updateEdge',
    run: async (l) => {
      const edge = await Mutation.createEdge({}, { sourceRef: srcNode.id, targetRef: otherNode.id, loc: uniq('ue') }, ctx());
      return Mutation.updateEdge({}, { edgeRef: edge.id, loc: l }, ctx());
    },
  },
  {
    name: 'createNode (inline edge loc)', mutation: 'createNode',
    run: (l) => Mutation.createNode({}, { input: { memoryRef: mem.urn, loc: uniq('ie'), name: 'x', edges: [{ targetRef: otherNode.id, loc: l }] } }, ctx()),
  },
];

const mcpDoors: Door[] = [
  { name: 'amalit_create_node', run: (l) => mcp.callTool('amalit_create_node', { urn: nodeUrn(l), name: 'x' }) },
  { name: 'amalit_create_parent_node', run: (l) => mcp.callTool('amalit_create_parent_node', { urn: nodeUrn(l), name: 'x' }) },
  { name: 'amalit_create_task', run: (l) => mcp.callTool('amalit_create_task', { urn: nodeUrn(l), name: 'x' }) },
  { name: 'amalit_create_review', run: (l) => mcp.callTool('amalit_create_review', { urn: nodeUrn(l), name: 'x' }) },
  { name: 'amalit_update_task (a loc no node holds)', update: true, run: (l) => mcp.callTool('amalit_update_task', { urn: nodeUrn(l), name: 'x' }) },
  { name: 'amalit_update_review (a loc no node holds)', update: true, run: (l) => mcp.callTool('amalit_update_review', { urn: nodeUrn(l), name: 'x' }) },
  { name: 'amalit_update_node (a loc no node holds)', update: true, run: (l) => mcp.callTool('amalit_update_node', { urn: nodeUrn(l), name: 'x' }) },
  { name: 'amalit_create_edge (edge loc)', run: (l) => mcp.callTool('amalit_create_edge', { sourceUrn: srcNode.id, targetUrn: otherNode.id, loc: l }) },
  {
    name: 'amalit_update_edge (edge loc)',
    run: async (l) => {
      const edge = await Mutation.createEdge({}, { sourceRef: srcNode.id, targetRef: otherNode.id, loc: uniq('mue') }, ctx());
      return mcp.callTool('amalit_update_edge', { edgeRef: edge.id, loc: l });
    },
  },
  {
    name: 'amalit_update_node (inline edge loc)',
    run: async (l) => mcp.callTool('amalit_update_node', { urn: nodeUrn((await makeNode(uniq('mun'))).loc), edges: [{ targetUrn: nodeUrn('other'), loc: l }] }),
  },
  {
    name: 'amalit_create_node (inline edge loc)',
    run: (l) => mcp.callTool('amalit_create_node', { urn: nodeUrn(uniq('mie')), name: 'x', edges: [{ targetUrn: nodeUrn('other'), loc: l }] }),
  },
  {
    name: 'amalit_move_node (targetUrn)',
    run: async (l) => mcp.callTool('amalit_move_node', { urn: nodeUrn((await makeNode(uniq('mm'))).loc), targetUrn: nodeUrn(l) }),
  },
];

/** The text of an MCP refusal: the loc rule or the URN layer's refusal of the whole URN; an update door may also find no node. */
const MCP_REFUSAL = /is not a valid loc|is not a fully qualified/;
const MCP_UPDATE_REFUSAL = /is not a valid loc|is not a fully qualified|Node not found/;
const LOC_REFUSAL = /is not a valid loc/;

describe('#8898 part 1: a new loc with white space is refused at every write door', () => {
  for (const door of graphqlDoors) {
    describe(`GraphQL ${door.name}`, () => {
      if (!door.update) {
        it('control: a loc without white space is written', async () => {
          await expect(door.run(uniq('ctl'))).resolves.toBeTruthy();
        });
      }
      for (const [label, ws, shape] of SHAPES) {
        it(`refuses ${label}`, async () => {
          const before = await whiteSpaceLocs();
          const err = await failureOf(() => door.run(shape(ws)));
          if (door.trims && /^(leading|trailing)/.test(label)) {
            if (err) expect(err.extensions?.code, 'a typed answer, not a crash').not.toBe('INTERNAL_SERVER_ERROR');
            expect(await whiteSpaceLocs(), 'no row with white space may be written').toEqual(before);
            return;
          }
          expect(err, 'the door must refuse').not.toBeNull();
          expect(err!.extensions?.code, 'a typed refusal, not a crash').not.toBe('INTERNAL_SERVER_ERROR');
          const text = String(err!.message);
          if (LOC_REFUSAL.test(text)) {
            expect(err!.extensions?.code).toBe('BAD_USER_INPUT');
            expect(text, 'the value must not come back').not.toContain(MARK);
          } else {
            expect(door.urnText || door.update, `${door.name} must answer with the loc rule, got: ${text.slice(0, 80)}`).toBe(true);
          }
          expect(await whiteSpaceLocs(), 'no row may be written').toEqual(before);
        });
      }
    });
  }

  for (const door of mcpDoors) {
    describe(`MCP ${door.name}`, () => {
      if (!door.update) {
        it('control: a loc without white space is written', async () => {
          const res = (await door.run(uniq('ctl'))) as McpResult;
          expect(res.isError, String(res.content?.[0]?.text)).not.toBe(true);
        });
      }
      for (const [label, ws, shape] of SHAPES) {
        it(`refuses ${label}`, async () => {
          const before = await whiteSpaceLocs();
          const res = (await door.run(shape(ws))) as McpResult;
          expect(res.isError, 'the tool must refuse').toBe(true);
          const text = String(res.content?.[0]?.text ?? '');
          expect(text).toMatch(door.update ? MCP_UPDATE_REFUSAL : MCP_REFUSAL);
          expect(text, 'the value must not come back').not.toContain(MARK);
          expect(await whiteSpaceLocs(), 'no row may be written').toEqual(before);
        });
      }
    });
  }

  it('enumeration guard: every mutation that takes a loc or URN argument is pinned above or excluded with a reason', () => {
    const schema = buildASTSchema(parse(typeDefs), { assumeValidSDL: true });
    const NAME = /(loc|urn)$/i;
    const walk = (t: GraphQLInputType, seen: Set<string>): boolean => {
      const named = getNamedType(t);
      if (!isInputObjectType(named) || seen.has(named.name)) return false;
      seen.add(named.name);
      return Object.values(named.getFields()).some((f) => NAME.test(f.name) || walk(f.type, seen));
    };
    const takesLocOrUrn = Object.entries(schema.getMutationType()!.getFields())
      .filter(([, f]) => f.args.some((a) => NAME.test(a.name) || walk(a.type, new Set())))
      .map(([name]) => name)
      .sort();

    const pinned = new Set(graphqlDoors.map((d) => d.mutation).filter((m): m is string => !!m));
    const excluded: Record<string, string> = {
      allocateSpecNode: 'parentLoc names an existing parent; a spaced one answers SPEC_PARENT_NOT_NUMBERED',
      createQuestionLog: 'pinned by the wire test 4461-bad-loc-one-answer',
      createAgentSchedule: 'entryNodeUrn names an existing entry node, and no node is written',
      updateAgentSchedule: 'entryNodeUrn names an existing entry node, and no node is written',
      triggerAppRun: 'entryNodeUrn names an existing entry node, and no node is written',
      createAgentWebhook: 'entryNodeUrn names an existing entry node, and no node is written',
      recordUsage: 'event.nodeLoc is text on a usage record, not a node address',
      publishRevision: 'revisionLoc names an existing revision',
      restoreRevision: 'revisionLoc names an existing revision',
      deleteAgentRevision: 'revisionLoc names an existing revision',
      updateSpecNode: 'an update door: its loc names an existing node, through the same core as updateNode',
      updateReviewNode: 'an update door: its loc names an existing node, through the same core as updateNode',
      updateTaskNode: 'an update door: its loc names an existing node, through the same core as updateNode',
      planNodeMove: 'a plan: it reads and writes nothing',
      replaceSubtree: 'retired: it answers REPLACE_SUBTREE_RETIRED',
      cloneMemory: 'targetUrn is a memory address, not a node loc; part 3 pins the locs it carries',
      extractParentNodeToMemory: 'targetUrn is a memory address, not a node loc; part 3 pins the locs it carries',
      updateAgent: 'urn is an Agent address, not a node loc',
      createApp: 'urn is an App address, not a node loc',
      createAppWithGrantReport: 'urn is an App address, not a node loc',
      updateApp: 'urn is an App address, not a node loc',
      createOrganization: 'urn is an organization slug, not a node loc',
      updateOrganization: 'urn is an organization slug, not a node loc',
      updateMemory: 'urn is a memory address, not a node loc',
      transferMemoryOwnership: 'expectedNewUrn is a memory address, not a node loc',
    };
    const unaccounted = takesLocOrUrn.filter((m) => !pinned.has(m) && !(m in excluded));
    expect(unaccounted, 'a new door that takes a loc or URN needs a row in the table, or a reason in the exclusion list').toEqual([]);
    const stale = [...pinned, ...Object.keys(excluded)].filter((m) => !takesLocOrUrn.includes(m));
    expect(stale, 'an entry for a mutation that no longer takes a loc or URN').toEqual([]);
  });
});

describe('#8898 part 2: a stored loc with white space stays readable and writable until its rename', () => {
  const storedSpaced = async (loc = 'q z') => {
    await db.node.deleteMany({ where: { memoryId: mem.id, loc } });
    return makeNode(loc);
  };
  const reload = (id: string) => db.node.findUniqueOrThrow({ where: { id } });

  it('is read by id, by URN, and through MCP get_node and get_nodes', async () => {
    const stored = await storedSpaced();
    expect((await Query.node({}, { ref: stored.id }, ctx())).loc).toBe('q z');
    expect((await Query.node({}, { ref: nodeUrn('q z') }, ctx())).id).toBe(stored.id);
    const one = (await mcp.callTool('amalit_get_node', { urn: nodeUrn('q z') })) as McpResult;
    expect(one.isError).not.toBe(true);
    expect(String(one.content?.[0]?.text)).toContain('content of q z');
    const many = (await mcp.callTool('amalit_get_nodes', { memoryUrn: mem.urn, locPrefix: 'q z' })) as McpResult;
    expect(many.isError).not.toBe(true);
    expect(String(many.content?.[0]?.text)).toContain('content of q z');
  });

  it('is updated by id', async () => {
    const stored = await storedSpaced();
    expect((await Mutation.updateNode({}, { input: { ref: stored.id, name: 'by id' } }, ctx())).name).toBe('by id');
    expect((await reload(stored.id)).loc).toBe('q z');
  });

  it('is updated by memoryRef + loc', async () => {
    const stored = await storedSpaced();
    expect((await Mutation.updateNode({}, { input: { memoryRef: mem.urn, loc: 'q z', name: 'by loc' } }, ctx())).name).toBe('by loc');
    expect((await reload(stored.id)).loc).toBe('q z');
  });

  it('is updated by URN', async () => {
    const stored = await storedSpaced();
    expect((await Mutation.updateNode({}, { input: { ref: nodeUrn('q z'), name: 'by urn' } }, ctx())).name).toBe('by urn');
    expect((await reload(stored.id)).loc).toBe('q z');
  });

  it('is updated through MCP update_node', async () => {
    const stored = await storedSpaced();
    const res = (await mcp.callTool('amalit_update_node', { urn: nodeUrn('q z'), name: 'by mcp' })) as McpResult;
    expect(res.isError).not.toBe(true);
    expect((await reload(stored.id)).name).toBe('by mcp');
  });

  it('is re-imported by loc (importNode, an upsert)', async () => {
    const stored = await storedSpaced();
    await Mutation.importNode({}, { input: { memoryRef: mem.urn, loc: 'q z', name: 'again', content: 'new body', contentType: 'text/markdown' } }, ctx());
    const row = await reload(stored.id);
    expect(row.loc).toBe('q z');
    expect(row.content).toContain('new body');
    expect(await db.node.count({ where: { memoryId: mem.id, loc: 'q z', deletedAt: null } })).toBe(1);
  });

  it('an update cannot give a node a loc: `ref` together with a different spaced `loc` is refused and changes nothing', async () => {
    const stored = await storedSpaced();
    const err = await failureOf(() => Mutation.updateNode({}, { input: { ref: stored.id, loc: 'a b', name: 'moved?' } }, ctx()));
    expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
    const row = await reload(stored.id);
    expect(row.loc).toBe('q z');
    expect(row.name).not.toBe('moved?');
  });

  it('an update by loc at a spaced address that no node holds is refused, and writes no row', async () => {
    const before = await whiteSpaceLocs();
    const err = await failureOf(() => Mutation.updateNode({}, { input: { memoryRef: mem.urn, loc: 'nobody home', name: 'x' } }, ctx()));
    expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(await whiteSpaceLocs()).toEqual(before);
  });

  it('the write core refuses a loc that is not the targeted node\'s own, in an update and in an upsert (defence in depth: no public door reaches it)', async () => {
    const stored = await storedSpaced();
    for (const mode of ['update', 'upsert'] as const) {
      const err = await failureOf(() =>
        writeNodeCore({ memoryId: mem.id, loc: `other ${mode}`, name: 'x' } as never, ctx(), mode, { targetNodeId: stored.id, ownerLimit: 'count-only', sizeCeiling: 'check' } as never),
      );
      expect(err?.extensions?.code, mode).toBe('BAD_USER_INPUT');
    }
    expect((await reload(stored.id)).loc).toBe('q z');
    expect(await db.node.count({ where: { memoryId: mem.id, loc: { startsWith: 'other ' } } })).toBe(0);
  });

  it('a stored spaced node that was deleted answers an update like an address nobody holds', async () => {
    const stored = await storedSpaced('gone z');
    await db.node.update({ where: { id: stored.id }, data: { deletedAt: new Date() } });
    const err = await failureOf(() => Mutation.updateNode({}, { input: { memoryRef: mem.urn, loc: 'gone z', name: 'x' } }, ctx()));
    expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
    expect((await reload(stored.id)).deletedAt).not.toBeNull();
  });
});

describe('#8898 part 3: a stored loc that is carried is not authored, so a move or a copy keeps it (ruling A on the gate)', () => {
  // Refusing the carry would block moving or cloning any subtree that holds a stored spaced node, #8901's own rename of a
  // parent included. A NEW loc that a caller authors still refuses (part 1). #8901's preflight re-counts spaced locs, node
  // and edge, at run time, because a copy can add rows after the census.
  it('moveNode of a subtree carries a stored spaced child under the new parent and leaves nothing at the old loc', async () => {
    const parent = await makeNode('carry-p');
    await makeNode('carry-p:x y');
    await Mutation.moveNode({}, { sourceRef: parent.id, targetUrn: nodeUrn('carry-moved') }, ctx());
    expect(await db.node.count({ where: { memoryId: mem.id, loc: 'carry-moved:x y', deletedAt: null } }), 'the child keeps its stored suffix').toBe(1);
    expect(await db.node.count({ where: { memoryId: mem.id, loc: 'carry-p:x y', deletedAt: null } }), 'nothing is left at the old loc').toBe(0);
  });

  it('MCP move_node carries a stored spaced child the same way', async () => {
    const parent = await makeNode('mcarry-p');
    await makeNode('mcarry-p:x y');
    const res = (await mcp.callTool('amalit_move_node', { urn: nodeUrn('mcarry-p'), targetUrn: nodeUrn('mcarry-moved') })) as McpResult;
    expect(res.isError, String(res.content?.[0]?.text)).not.toBe(true);
    expect(await db.node.count({ where: { memoryId: mem.id, loc: 'mcarry-moved:x y', deletedAt: null } })).toBe(1);
    expect((await db.node.findUniqueOrThrow({ where: { id: parent.id } })).loc).toBe('mcarry-moved');
  });

  it('cloneMemory copies a stored spaced loc into the new memory', async () => {
    const from = await memoryRow('cl-src');
    await makeNode('cl a', from.id);
    const out = await Mutation.cloneMemory({}, { ref: from.id, targetUrn: `hrn:mem:${org.urn}:cl-dst` }, ctx());
    const copied = await db.node.findMany({ where: { memoryId: out.id, deletedAt: null }, select: { loc: true } });
    expect(copied.map((n) => n.loc)).toContain('cl a');
  });

  it('extractParentNodeToMemory copies a stored spaced child into the new memory, with the child keeping its suffix', async () => {
    const from = await memoryRow('ex-src');
    const parent = await makeNode('ex-p', from.id);
    await makeNode('ex-p:a b', from.id);
    const out = await Mutation.extractParentNodeToMemory({}, { parentRef: parent.id, targetUrn: `hrn:mem:${org.urn}:ex-dst`, move: false }, ctx());
    const copied = (await db.node.findMany({ where: { memoryId: out.id, deletedAt: null }, select: { loc: true } })).map((n) => n.loc);
    expect(copied.filter((l) => WS_RE.test(l)).every((l) => l.endsWith('a b')), `the copied locs: ${copied.join(' | ')}`).toBe(true);
    expect(copied.some((l) => l.endsWith('a b'))).toBe(true);
  });

  it('createEdge between two stored spaced nodes derives an edge loc that holds the same white space', async () => {
    const a = await makeNode('edge a');
    const b = await makeNode('edge b');
    const edge = await Mutation.createEdge({}, { sourceRef: a.id, targetRef: b.id, name: 'rel' }, ctx());
    expect(edge.loc).toBe('edge a:rel:edge b');
  });

  it('an authored loc still refuses where a carried one does not: the same move to a spaced destination is refused', async () => {
    const parent = await makeNode('carry-q');
    const err = await failureOf(() => Mutation.moveNode({}, { sourceRef: parent.id, targetUrn: nodeUrn('carry q') }, ctx()));
    expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
  });
});

describe('#8898 part 4: the tolerant URN split keeps decomposing a stored loc with white space', () => {
  it('a loc with a space inside', () => {
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo bar')).toEqual({ memoryUrn: 'acme.example:mem', loc: 'foo bar' });
  });
  it('a stored loc with a space inside and a registered #data fragment', () => {
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo bar#data')).toMatchObject({ loc: 'foo bar', fragment: 'data', literalLoc: 'foo bar#data' });
  });
  // The retry splits the text BEFORE the `#`, which here ends in white space. The library refuses a trailing white space
  // character (urn-lib-js#80, pinned by #8836), so the retry splits it without that run and puts the run back on the loc.
  // These expectations are unchanged by the bump (the full table is in urnLibBump8959.test.ts).
  it('the retry on the text before a "#" recovers `foo #bar` as one loc (and a tab before the "#" likewise)', () => {
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo #bar')).toEqual({ memoryUrn: 'acme.example:mem', loc: 'foo #bar', corruptFragment: true });
    expect(splitNodeUrnTolerant('hrn:node:acme.example:mem:foo\t#x')).toEqual({ memoryUrn: 'acme.example:mem', loc: 'foo\t#x', corruptFragment: true });
  });
});
