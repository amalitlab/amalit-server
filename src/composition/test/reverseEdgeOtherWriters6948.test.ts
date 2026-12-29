/**
 * #6948 (cor:dmo:060:03, cor:agt:110:02; cap V105): the reverse-link warning of #6762 for the other writers: node
 * writes that carry links (GraphQL updateNode, MCP amalit_update_node edges/addEdges), mergeNodes, mergeMemories, and
 * renaming a link (GraphQL updateEdge, MCP amalit_update_edge). Only links the call made new count; at most five items
 * per operation; links the caller may not read are neither named nor counted.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { taskWarningsPlugin } from '../../modules/proj/api/graphql/taskWarningsPlugin.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { mergeMemoryGraph } from '../../modules/core/controller/operations/mergeMemories.js';
import { remedyOf } from '../../modules/core/lib/nodeAdviceRemedy.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;
type Warning = { path?: string; code: string; text: string; edgeUrn?: string };

let orgId: string;
let memoryId: string;
let memoryUrn: string;
let ownerId: string;
let aId: string;
let bId: string;
let server: ApolloServer<Context>;

const ownerCtx = async (): Promise<Context> => {
  const u = await db.user.findUniqueOrThrow({ where: { id: ownerId } });
  return { workerCredential: null, db, roles: u.roles as Context['roles'], userId: ownerId, clientId: `user:${ownerId}` };
};
const short = (urn: string) => urn.replace(/^(?:ama|hrn):mem:/, '');
const edgeUrnOf = (loc: string, mem = memoryUrn) => `ama:edge:${short(mem)}:${loc}`;
const nodeUrnOf = (loc: string, mem = memoryUrn) => `ama:node:${short(mem)}:${loc}`;
const node = async (loc: string, mem = memoryId) => (await M.createNode({}, { input: { memoryRef: mem, loc, name: loc } }, await ownerCtx())).id as string;
const link = async (sourceRef: string, targetRef: string, name: string | null) => M.createEdge({}, { sourceRef, targetRef, name }, await ownerCtx());

async function gql(query: string, variables: Record<string, unknown>) {
  const result = await server.executeOperation({ query, variables }, { contextValue: await ownerCtx() });
  if (result.body.kind !== 'single') throw new Error('unexpected response');
  return result.body.singleResult;
}
const reverseWarnings = (r: { extensions?: Record<string, unknown> }) =>
  ((r.extensions?.warnings ?? []) as Warning[]).filter(w => w.code.startsWith('edge.create.reverse'));
const UPDATE = 'mutation($ref: String!, $edges: [NodeEdgeInput!]) { updateNode(input: { ref: $ref, edges: $edges }) { id } }';
const mcp = () => createTestableMcpServer({ workerCredential: null, userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` });
const mcpWarnings = (text: string) => text.split('Warning [edge.create.reverse-').length - 1;

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'o6948', urn: `o6948-${t}` } });
  orgId = org.id;
  const owner = await db.user.create({ data: { id: generateId(), handle: `owner-${t}` } });
  ownerId = owner.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
  const mem = await M.createMemory({}, { orgRef: org.id, name: `m6948-${t}` }, await ownerCtx());
  memoryId = mem.id;
  memoryUrn = mem.urn;
  aId = await node('n:a');
  bId = await node('n:b');
  server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
});
afterEach(async () => { await server.stop().catch(() => {}); }); // an MCP-only test never started it

describe('#6948 node writes that carry their links', () => {
  it('1-2 GraphQL updateNode warns once for a new reverse link, not again on a resend, and only for a newly added one', async () => {
    const first = await link(aId, bId, 'contrasts-with');
    const edges = [{ targetRef: aId, name: 'contrasts-with' }];
    const saved = await gql(UPDATE, { ref: bId, edges });
    expect(saved.errors).toBeUndefined();
    expect(saved.data?.updateNode).toEqual({ id: bId });
    expect(reverseWarnings(saved)).toEqual([{ path: 'updateNode', code: 'edge.create.reverse-exists', text: expect.any(String), remedy: remedyOf('edge.create.reverse-exists'), edgeUrn: edgeUrnOf(first.loc) }]);
    expect(await db.edge.count({ where: { sourceId: bId, targetId: aId, deletedAt: null } })).toBe(1);

    const again = await gql(UPDATE, { ref: bId, edges });
    expect(again.errors).toBeUndefined();
    expect(reverseWarnings(again)).toEqual([]);

    const cId = await node('n:c');
    const third = await link(cId, bId, 'contrasts-with');
    const more = await gql(UPDATE, { ref: bId, edges: [...edges, { targetRef: cId, name: 'contrasts-with' }] });
    expect(reverseWarnings(more)).toEqual([expect.objectContaining({ code: 'edge.create.reverse-exists', edgeUrn: edgeUrnOf(third.loc) })]);
  });

  it('1-2 MCP amalit_update_node (edges, then addEdges) warns after its own text, once per new reverse link', async () => {
    const first = await link(aId, bId, 'contrasts-with');
    const client = mcp();
    const out = await client.callToolText('amalit_update_node', { urn: nodeUrnOf('n:b'), edges: [{ targetUrn: nodeUrnOf('n:a'), name: 'contrasts-with' }] });
    expect(out).toMatch(/^Node updated: /);
    expect(out.indexOf('Warning [edge.create.reverse-exists]')).toBeGreaterThan(out.indexOf('Node updated: '));
    expect(out).toContain(edgeUrnOf(first.loc));
    expect(mcpWarnings(out)).toBe(1);
    const again = await client.callToolText('amalit_update_node', { urn: nodeUrnOf('n:b'), edges: [{ targetUrn: nodeUrnOf('n:a'), name: 'contrasts-with' }] });
    expect(mcpWarnings(again)).toBe(0);
    // addEdges: an item reported unchanged is not new; a new reverse link is.
    const cId = await node('n:c');
    const third = await link(cId, bId, 'contrasts-with');
    const added = await client.callToolText('amalit_update_node', { urn: nodeUrnOf('n:b'), addEdges: [{ targetUrn: nodeUrnOf('n:a'), name: 'contrasts-with' }, { targetUrn: nodeUrnOf('n:c'), name: 'contrasts-with' }] });
    expect(added).toContain('1 added, 1 unchanged');
    expect(mcpWarnings(added)).toBe(1);
    // #8910: the remedy line follows the named link.
    expect(added).toContain(`\nRemedy: ${remedyOf('edge.create.reverse-exists')}`);
    expect(added).toContain(edgeUrnOf(third.loc));
    expect(added).not.toContain(edgeUrnOf(first.loc));
  });
});

describe('#7403 the response key does not decide whether a GraphQL write is advised', () => {
  // One key per case: the plain name, an alias, and an alias spelled `mcp`, which the server once used for "no GraphQL operation".
  it.each([['updateNode', 'updateNode'], ['probe', 'probe: updateNode'], ['mcp', 'mcp: updateNode']])(
    'GraphQL updateNode answered under the key %s warns for a new reverse link', async (key, field) => {
      const first = await link(aId, bId, 'contrasts-with');
      const saved = await gql(
        `mutation($ref: String!, $edges: [NodeEdgeInput!]) { ${field}(input: { ref: $ref, edges: $edges }) { id } }`,
        { ref: bId, edges: [{ targetRef: aId, name: 'contrasts-with' }] },
      );
      expect(saved.errors).toBeUndefined();
      expect(saved.data?.[key]).toEqual({ id: bId });
      expect(reverseWarnings(saved)).toEqual([{ path: key, code: 'edge.create.reverse-exists', text: expect.any(String), remedy: remedyOf('edge.create.reverse-exists'), edgeUrn: edgeUrnOf(first.loc) }]);
    },
  );
});

describe('#6948 MCP amalit_create_node with edges (blind seat AT0.15728.1.18)', () => {
  // A new node has no incoming link, so a create can only make a reverse pair when it resurrects a soft-deleted node
  // whose incoming links survived the soft delete.
  const CREATE = (edges: unknown[]) => ({ urn: nodeUrnOf('n:x'), name: 'x', nodeType: 'info', edges });
  const toA = () => [{ targetUrn: nodeUrnOf('n:a'), name: 'contrasts-with' }];

  it('a resurrecting create that makes a reverse link warns once after its receipt; a refused re-create warns nothing', async () => {
    const xId = await node('n:x');
    const back = await link(aId, xId, 'contrasts-with');
    await M.deleteNode({}, { nodeRef: xId }, await ownerCtx());
    const client = mcp();
    const out = await client.callToolText('amalit_create_node', CREATE(toA()));
    expect(out).toMatch(/^Node saved: /);
    expect(out.indexOf('Warning [edge.create.reverse-exists]')).toBeGreaterThan(out.indexOf('Node saved: '));
    expect(out).toContain(edgeUrnOf(back.loc));
    expect(mcpWarnings(out)).toBe(1);

    const refused = await client.callToolText('amalit_create_node', CREATE(toA()));
    expect(refused).not.toMatch(/^Node saved: /);
    expect(mcpWarnings(refused)).toBe(0);
  });

  it('a resurrecting create whose link survived the soft delete did not make it new, so it does not warn', async () => {
    const xId = await node('n:x');
    await link(aId, xId, 'contrasts-with');
    await link(xId, aId, 'contrasts-with');
    await M.deleteNode({}, { nodeRef: xId }, await ownerCtx());
    const out = await mcp().callToolText('amalit_create_node', CREATE(toA()));
    expect(out).toMatch(/^Node saved: /);
    expect(mcpWarnings(out)).toBe(0);
    expect(await db.edge.count({ where: { sourceId: xId, targetId: aId, deletedAt: null } })).toBe(1);
  });
});

describe('#6948 renaming a link', () => {
  it('3 GraphQL updateEdge warns when the name changes to a reverse twin, not on the same name or a description', async () => {
    const first = await link(aId, bId, 'contrasts-with');
    const renamed = await link(bId, aId, 'x');
    const UPD = 'mutation($e: ID!, $n: String) { updateEdge(edgeRef: $e, name: $n) { id name } }';
    const r = await gql(UPD, { e: renamed.id, n: 'contrasts-with' });
    expect(r.errors).toBeUndefined();
    expect(r.data?.updateEdge).toEqual({ id: renamed.id, name: 'contrasts-with' });
    expect(reverseWarnings(r)).toEqual([expect.objectContaining({ path: 'updateEdge', code: 'edge.create.reverse-exists', edgeUrn: edgeUrnOf(first.loc) })]);
    expect(reverseWarnings(await gql(UPD, { e: renamed.id, n: 'contrasts-with' }))).toEqual([]);
    expect(reverseWarnings(await gql('mutation($e: ID!) { updateEdge(edgeRef: $e, description: "d") { id } }', { e: renamed.id }))).toEqual([]);
  });

  it('3 MCP amalit_update_edge warns once after its receipt', async () => {
    const first = await link(aId, bId, 'contrasts-with');
    const renamed = await link(bId, aId, 'x');
    const client = mcp();
    const out = await client.callToolText('amalit_update_edge', { edgeRef: renamed.id, name: 'contrasts-with' });
    expect(out).toMatch(/^Edge updated: /);
    expect(mcpWarnings(out)).toBe(1);
    expect(out).toContain(edgeUrnOf(first.loc));
    expect(mcpWarnings(await client.callToolText('amalit_update_edge', { edgeRef: renamed.id, description: 'only this' }))).toBe(0);
  });

  it('2 a rename that duplicates a live link (same source, target and name) is not new and does not warn', async () => {
    await link(aId, bId, 'contrasts-with');
    await M.createEdge({}, { sourceRef: bId, targetRef: aId, name: 'contrasts-with' }, await ownerCtx());
    const twin = await M.createEdge({}, { sourceRef: bId, targetRef: aId, name: 'x' }, await ownerCtx());
    const r = await gql('mutation($e: ID!) { updateEdge(edgeRef: $e, name: "contrasts-with") { id } }', { e: twin.id });
    expect(r.errors).toBeUndefined();
    expect(reverseWarnings(r)).toEqual([]);
  });

  it('2 MCP removeEdges + addEdges of the same link in one call: it existed before the call, so no warning', async () => {
    await link(aId, bId, 'contrasts-with');
    const back = await link(bId, aId, 'contrasts-with');
    const out = await mcp().callToolText('amalit_update_node', {
      urn: nodeUrnOf('n:b'), removeEdges: [back.id], addEdges: [{ targetUrn: nodeUrnOf('n:a'), name: 'contrasts-with', loc: 'b-to-a-again' }],
    });
    expect(out).toContain('1 added, 0 unchanged, 1 removed');
    expect(mcpWarnings(out)).toBe(0);
  });
});

describe('#6948 merges', () => {
  const MERGE = 'mutation($s: String!, $t: String!) { mergeNodes(input: { source: $s, target: $t, include: [EDGES], deleteSource: true }) { id } }';

  it('4 mergeNodes warns for a reverse pair it creates', async () => {
    const first = await link(aId, bId, 'contrasts-with');
    const xId = await node('n:x');
    await link(xId, aId, 'contrasts-with'); // becomes B -> A
    const r = await gql(MERGE, { s: xId, t: bId });
    expect(r.errors).toBeUndefined();
    expect(reverseWarnings(r)).toEqual([expect.objectContaining({ path: 'mergeNodes', code: 'edge.create.reverse-exists', edgeUrn: edgeUrnOf(first.loc) })]);
  });

  it('4 mergeNodes does not warn for a pair that moves with both its ends', async () => {
    const xId = await node('n:x');
    const yId = await node('n:y');
    await link(xId, yId, 'contrasts-with');
    await link(yId, xId, 'contrasts-with');
    const r = await gql(MERGE, { s: xId, t: bId });
    expect(r.errors).toBeUndefined();
    expect(reverseWarnings(r)).toEqual([]);
  });

  const MERGE_MEM = 'mutation($s: String!, $t: String!) { mergeMemories(input: { source: $s, target: $t, include: [EDGES] }) { id } }';
  const other = async () => (await M.createMemory({}, { orgRef: orgId, name: `m6948-src-${generateId()}` }, await ownerCtx()));

  it('4 mergeMemories warns for a reverse pair a fold creates', async () => {
    const first = await link(aId, bId, 'contrasts-with');
    const src = await other();
    const sa = await node('n:a', src.id); // folds into A
    const sb = await node('n:b', src.id); // folds into B
    await link(sb, sa, 'contrasts-with'); // becomes B -> A
    const r = await gql(MERGE_MEM, { s: src.id, t: memoryId });
    expect(r.errors).toBeUndefined();
    expect(reverseWarnings(r)).toEqual([expect.objectContaining({ path: 'mergeMemories', code: 'edge.create.reverse-exists', edgeUrn: edgeUrnOf(first.loc) })]);
  });

  it('4 mergeMemories does not warn for a pair that moves with both its ends', async () => {
    const src = await other();
    const sc = await node('n:c', src.id);
    const sd = await node('n:d', src.id);
    await link(sc, sd, 'contrasts-with');
    await link(sd, sc, 'contrasts-with');
    const r = await gql(MERGE_MEM, { s: src.id, t: memoryId });
    expect(r.errors).toBeUndefined();
    expect(reverseWarnings(r)).toEqual([]);
  });
});

describe('#6948 the cap (V105) and readability', () => {
  async function incoming(target: string, n: number) {
    const ids: string[] = [];
    const locs: string[] = [];
    for (let i = 1; i <= n; i += 1) {
      const id = await node(`n:t${i}`);
      ids.push(id);
      locs.push((await link(id, target, 'r')).loc);
    }
    return { ids, locs: [...locs].sort() };
  }

  it('5 five readable reverse links: five named, no reverse-more', async () => {
    const { ids, locs } = await incoming(bId, 5);
    const r = await gql(UPDATE, { ref: bId, edges: ids.map(id => ({ targetRef: id, name: 'r' })) });
    expect(reverseWarnings(r).map(w => w.edgeUrn)).toEqual(locs.map(l => edgeUrnOf(l)));
    expect(reverseWarnings(r).some(w => w.code === 'edge.create.reverse-more')).toBe(false);
  });

  it('5 six: the first four by loc are named, then reverse-more with no URN and no number', async () => {
    const { ids, locs } = await incoming(bId, 6);
    const r = await gql(UPDATE, { ref: bId, edges: ids.map(id => ({ targetRef: id, name: 'r' })) });
    const got = reverseWarnings(r);
    expect(got).toHaveLength(5);
    expect(got.slice(0, 4).map(w => w.edgeUrn)).toEqual(locs.slice(0, 4).map(l => edgeUrnOf(l)));
    expect(got[4]).toEqual({ path: 'updateNode', code: 'edge.create.reverse-more', text: 'More links in this call have a link with the same name in the opposite direction. Only the first ones are named.', remedy: remedyOf('edge.create.reverse-more') });
  });

  it('6 six matches, five readable: five named, no reverse-more', async () => {
    const { ids, locs } = await incoming(bId, 5);
    const sixth = await node('n:t6');
    const stranger = await db.user.create({ data: { id: generateId(), handle: `hidden-${generateId()}` } });
    const hidden = await db.memory.create({ data: { id: generateId(), name: 'Hidden', urn: `hidden6948-${generateId()}.example:private`, class: 'private', userId: stranger.id, ownerUserId: stranger.id } });
    await db.edge.create({ data: { id: generateId(), memoryId: hidden.id, sourceId: sixth, targetId: bId, loc: '0-hidden', name: 'r' } });
    const r = await gql(UPDATE, { ref: bId, edges: [...ids, sixth].map(id => ({ targetRef: id, name: 'r' })) });
    expect(reverseWarnings(r).map(w => w.edgeUrn)).toEqual(locs.map(l => edgeUrnOf(l)));
    expect(JSON.stringify(r.extensions)).not.toContain('0-hidden');
  });
});

describe('#6948 no false, failed or refused advice', () => {
  it('7 a refused write carries no warning; a failing lookup leaves the write and gives none', async () => {
    await link(aId, bId, 'contrasts-with');
    const refused = await gql(UPDATE, { ref: bId, edges: [{ targetRef: aId, name: 'contrasts-with' }, { targetRef: 'no-such-node', name: 'contrasts-with' }] });
    expect(refused.errors?.length).toBeGreaterThan(0);
    expect(reverseWarnings(refused)).toEqual([]);
    const { reverseEdgeWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const links = [{ sourceId: bId, targetId: aId, name: 'contrasts-with', memoryId, loc: 'n:b:contrasts-with:n:a' }];
      expect(await reverseEdgeWarnings(db, links, async () => [memoryId], async () => { throw new Error('private'); }, async () => false)).toEqual([]);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    } finally { log.mockRestore(); }
  });

  it.each([
    ['names that differ only in capitals', 'Contrasts-With', false, false],
    ['an unnamed link', null, false, false],
    ['a deleted reverse link', 'contrasts-with', true, false],
    ['a self-link', 'contrasts-with', false, true],
  ])('8 %s: no warning', async (_label, name, deleted, self) => {
    const first = await link(self ? bId : aId, bId, self ? 'other' : 'contrasts-with');
    if (deleted) await db.edge.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    if (self) await link(aId, bId, 'contrasts-with');
    const r = await gql(UPDATE, { ref: bId, edges: [{ targetRef: self ? bId : aId, name }] });
    expect(r.errors).toBeUndefined();
    expect(reverseWarnings(r)).toEqual([]);
  });
});

describe('#6948 blind seat AT0.15728.1.2: keys, bounds and logged faults', () => {
  it('2 a new link named "null" is new beside an unnamed link to the same target, and warns', async () => {
    const first = await link(aId, bId, 'null');
    await link(bId, aId, null);
    const r = await gql(UPDATE, { ref: bId, edges: [{ targetRef: aId, name: null }, { targetRef: aId, name: 'null' }] });
    expect(r.errors).toBeUndefined();
    expect(reverseWarnings(r)).toEqual([expect.objectContaining({ code: 'edge.create.reverse-exists', edgeUrn: edgeUrnOf(first.loc) })]);
  });

  it('7 a call with more new links than the limit skips the lookup, logs its fixed event and gives no advice', async () => {
    const { reverseEdgeWarnings, REVERSE_EDGE_LINK_LIMIT } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const links = Array.from({ length: REVERSE_EDGE_LINK_LIMIT + 1 }, (_, i) => ({ sourceId: bId, targetId: `t${i}`, name: 'r', memoryId, loc: `l${i}` }));
    const readable = vi.fn(async () => [memoryId]);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await reverseEdgeWarnings(db, links, readable, async () => true, async () => false)).toEqual([]);
      expect(readable).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.skipped' }));
    } finally { log.mockRestore(); }
  });

  it('7 the post-merge re-read: too many ids skip it, a fault is logged, neither throws', async () => {
    const { movedLinksAfterMerge, REVERSE_EDGE_LINK_LIMIT } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const findMany = vi.fn(async () => { throw new Error('private'); });
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const many = Array.from({ length: REVERSE_EDGE_LINK_LIMIT + 1 }, (_, i) => `e${i}`);
      expect(await movedLinksAfterMerge({ edge: { findMany } } as never, many)).toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
      expect(log).toHaveBeenLastCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.skipped' }));
      expect(await movedLinksAfterMerge({ edge: { findMany } } as never, ['e1'])).toEqual([]);
      expect(log).toHaveBeenLastCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    } finally { log.mockRestore(); }
  });

  it('7 an operation whose write failed gets no lookup and no advice; the others still do', async () => {
    const { recordNewLinks, responseNewLinkWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const ctx = {};
    const link1 = { sourceId: bId, targetId: aId, name: 'r', memoryId, loc: 'l1' };
    const failedLookup = vi.fn(async () => [{ code: 'edge.create.reverse-exists' as const, text: 't', remedy: 'r', edgeUrn: 'u1' }]);
    const okLookup = vi.fn(async () => [{ code: 'edge.create.reverse-exists' as const, text: 't', remedy: 'r', edgeUrn: 'u2' }]);
    recordNewLinks(ctx, 'failed', [link1], failedLookup);
    recordNewLinks(ctx, 'ok', [link1], okLookup);
    expect(await responseNewLinkWarnings(ctx, new Set(['failed']))).toEqual([{ path: 'ok', code: 'edge.create.reverse-exists', text: 't', remedy: 'r', edgeUrn: 'u2' }]);
    expect(failedLookup).not.toHaveBeenCalled();
  });

  it('4 mergeMemories collects at most limit + 1 moved edge ids', async () => {
    const src = await M.createMemory({}, { orgRef: orgId, name: `m6948-cap-${generateId()}` }, await ownerCtx());
    const sa = await node('n:a', src.id);
    const sb = await node('n:b', src.id);
    for (const name of ['r1', 'r2', 'r3']) await link(sa, sb, name);
    const movedEdgeIds: string[] = [];
    await mergeMemoryGraph(db, {
      ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: src.id, targetMemoryId: memoryId, fields: new Set(['EDGES']),
      deleteSourceMem: false, editor: { userId: ownerId }, movedEdgeIds, movedEdgeIdLimit: 1,
    });
    expect(await db.edge.count({ where: { sourceId: aId, targetId: bId, deletedAt: null } })).toBe(3);
    expect(movedEdgeIds).toHaveLength(2);
  });
});

describe('#7327 bounded concurrent lookups (the response, not the cap)', () => {
  const advice = (urn: string) => ({ code: 'edge.create.reverse-exists' as const, text: 't', remedy: 'r', edgeUrn: urn });
  const record = async (n: number, lookup: (i: number) => Promise<ReturnType<typeof advice>[]>) => {
    const { recordNewLinks } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const ctx = {};
    for (let i = 0; i < n; i++) {
      recordNewLinks(ctx, `w${i}`, [{ sourceId: bId, targetId: aId, name: 'r', memoryId, loc: `l${i}` }], () => lookup(i));
    }
    return ctx;
  };

  it('2 N aliased writes never run more lookups at once than the bound, and each still gets its advice in order', async () => {
    const { responseNewLinkWarnings, REVERSE_EDGE_LOOKUP_CONCURRENCY } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    let running = 0;
    let peak = 0;
    const ctx = await record(12, async (i) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(resolve => setTimeout(resolve, 5));
      running--;
      return [advice(`u${i}`)];
    });
    const out = await responseNewLinkWarnings(ctx, new Set());
    expect(out.map(w => w.path)).toEqual(Array.from({ length: 12 }, (_, i) => `w${i}`));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(REVERSE_EDGE_LOOKUP_CONCURRENCY);
  });

  it('2 a lookup that cannot start before the response budget ends is dropped, not run late; the started ones keep theirs', async () => {
    const { responseNewLinkWarnings, REVERSE_EDGE_LOOKUP_CONCURRENCY, REVERSE_EDGE_RESPONSE_START_BUDGET_MS } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const started: number[] = [];
    const real = Date.now();
    let offset = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => real + offset);
    try {
      const total = REVERSE_EDGE_LOOKUP_CONCURRENCY * 3;
      const ctx = await record(total, async (i) => {
        started.push(i);
        offset += REVERSE_EDGE_RESPONSE_START_BUDGET_MS + 1; // the first lookups use up the whole budget
        return [advice(`u${i}`)];
      });
      const out = await responseNewLinkWarnings(ctx, new Set());
      expect(started.length).toBeLessThan(total);
      expect(started.length).toBeLessThanOrEqual(REVERSE_EDGE_LOOKUP_CONCURRENCY);
      expect(out.map(w => w.path)).toEqual(started.map(i => `w${i}`));
    } finally { now.mockRestore(); }
  });
});

describe('#7327 blind seat: a dropped or failing lookup is logged by a fixed event and never fails the response', () => {
  const advice = { code: 'edge.create.reverse-exists' as const, text: 't', remedy: 'r', edgeUrn: 'u' };
  const link1 = (loc: string) => ({ sourceId: bId, targetId: aId, name: 'r', memoryId, loc });

  it('a lookup dropped for the start budget logs the fixed dropped event, no path or error', async () => {
    const { recordNewLinks, responseNewLinkWarnings, REVERSE_EDGE_LOOKUP_CONCURRENCY, REVERSE_EDGE_RESPONSE_START_BUDGET_MS } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const real = Date.now();
    let offset = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => real + offset);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ctx = {};
      for (let i = 0; i < REVERSE_EDGE_LOOKUP_CONCURRENCY * 2; i++) {
        recordNewLinks(ctx, `secret-path-${i}`, [link1(`l${i}`)], async () => { offset += REVERSE_EDGE_RESPONSE_START_BUDGET_MS + 1; return [advice]; });
      }
      await responseNewLinkWarnings(ctx, new Set());
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.dropped' }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret-path');
    } finally { now.mockRestore(); log.mockRestore(); }
  });

  it('a lookup that rejects gives its operation no advice, logs the fixed unavailable event, and the others still answer', async () => {
    const { recordNewLinks, responseNewLinkWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ctx = {};
      recordNewLinks(ctx, 'bad', [link1('l1')], async () => { throw new Error('private detail'); });
      recordNewLinks(ctx, 'good', [link1('l2')], async () => [advice]);
      expect(await responseNewLinkWarnings(ctx, new Set())).toEqual([{ path: 'good', ...advice }]);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private detail');
    } finally { log.mockRestore(); }
  });
});

describe('#7327 a same-name link the caller may not read does not suppress the advice (the lookup\'s duplicate read)', () => {
  // The duplicate read is pinned on the lookup itself, with real rows and the gates as arguments.
  async function lookup(readableMemories: string[], canRead: (edgeId: string) => boolean) {
    const { reverseEdgeWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const reverse = await link(aId, bId, 'contrasts-with'); // the readable reverse link
    const made = await link(bId, aId, 'contrasts-with'); // the link this call made
    const out = await reverseEdgeWarnings(db, [{ sourceId: bId, targetId: aId, name: 'contrasts-with', memoryId, loc: made.loc }],
      async () => readableMemories, async (_tx, id) => canRead(id), async () => false);
    return { out, reverse, made };
  }
  const duplicateIn = async (mem: string) => (await db.edge.create({ data: { id: generateId(), memoryId: mem, sourceId: bId, targetId: aId, loc: '0-dup', name: 'contrasts-with' } })).id;
  const otherMemory = async () => (await db.memory.create({ data: { id: generateId(), name: 'Other', urn: `other7327-${generateId()}.example:private`, class: 'private', userId: ownerId, ownerUserId: ownerId } as never })).id;

  it('3 a duplicate in a memory outside the readable set is not seen: the reverse link is named', async () => {
    const hidden = await otherMemory();
    await duplicateIn(hidden);
    const { out, reverse } = await lookup([memoryId], () => true);
    expect(out).toEqual([expect.objectContaining({ code: 'edge.create.reverse-exists', edgeUrn: edgeUrnOf(reverse.loc) })]);
  });

  it('3 a duplicate in a readable memory that the per-link gate refuses is not seen either', async () => {
    const held = await otherMemory();
    const dup = await duplicateIn(held);
    const { out, reverse } = await lookup([memoryId, held], id => id !== dup);
    expect(out).toEqual([expect.objectContaining({ code: 'edge.create.reverse-exists', edgeUrn: edgeUrnOf(reverse.loc) })]);
  });

  it('3 a duplicate the caller may read still means the link is not new: no advice', async () => {
    const held = await otherMemory();
    await duplicateIn(held);
    const { out } = await lookup([memoryId, held], () => true);
    expect(out).toEqual([]);
  });
});

describe('#7327 the per-link read gates decide where the memory pre-filter admits (mutants G1, G3, G3b)', () => {
  // A user with an App selected reads, in GraphQL's readable set, the user's own holding memory of ANOTHER App; the
  // per-link gates (MCP canReadMemory with the explicit-ref fold, and edgeQueries.edge) refuse it. The pre-filter admits
  // that memory, so only the per-link check keeps its link out: it must be neither named nor counted.
  let appId: string;
  let heldLoc: string;
  let heldMemoryId: string;
  const selected = async (): Promise<Context> => ({ ...(await ownerCtx()), appId, clientId: `app:${appId}` });
  const mcpSelected = () => createTestableMcpServer({ userId: ownerId, roles: ['READER'], appId, clientId: `app:${appId}` } as never);
  async function readableReverseLinks(n: number) {
    const locs: string[] = [];
    for (let i = 1; i <= n; i += 1) locs.push((await link(await node(`n:t${i}`), bId, 'r')).loc);
    return locs.sort();
  }

  beforeEach(async () => {
    const t = generateId().slice(-6);
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'A7327', urn: `a7327-${t}` } as never });
    appId = app.id;
    const other = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'B7327', urn: `b7327-${t}` } as never });
    const agent = await db.agent.create({ data: { id: generateId(), name: 'ag7327', urn: `ag7327-${t}`, organizationId: orgId } as never });
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    const held = await db.memory.create({ data: {
      id: generateId(), name: 'Held', urn: `held7327-${t}.example:private`, class: 'private', userId: ownerId, ownerUserId: ownerId,
      appId: other.id, userMemoryOfAgentId: agent.id,
    } as never });
    heldLoc = '0-held';
    heldMemoryId = held.id;
    // The link a→b in that memory is the reverse of the new link b→a the call makes.
    await db.edge.create({ data: { id: generateId(), memoryId: held.id, sourceId: aId, targetId: bId, loc: heldLoc, name: 'r' } });
  });

  it('1 the premise: the memory pre-filter admits that memory while the per-link gates refuse it', async () => {
    const { getAccessibleMemoryIds } = await import('../../modules/core/api/graphql/schema/resolvers.helpers.js');
    const { canReadMemory, EXPLICIT_REF } = await import('../../modules/core/mcp/access-control.js');
    const heldId = heldMemoryId;
    expect(await getAccessibleMemoryIds(await selected())).toContain(heldId);
    expect(await canReadMemory(db as never, { userId: ownerId, roles: ['READER'], appId, clientId: `app:${appId}` } as never, heldId, EXPLICIT_REF)).toBe(false);
  });

  it('1 MCP: canReadMemory (explicit ref) refuses what the pre-filter admits: the held link is neither named nor counted', async () => {
    const readable = await readableReverseLinks(5);
    const targets = ['n:a', 'n:t1', 'n:t2', 'n:t3', 'n:t4', 'n:t5'];
    const out = await mcpSelected().callToolText('amalit_update_node', {
      urn: nodeUrnOf('n:b'), edges: targets.map(loc => ({ targetUrn: nodeUrnOf(loc), name: 'r' })),
    });
    expect(out).toMatch(/^Node updated: /);
    // five readable matches and the held one: counted, the held link would be a sixth and turn the fifth item into reverse-more
    expect(mcpWarnings(out)).toBe(5);
    expect(out).not.toContain('edge.create.reverse-more');
    expect(out).not.toContain(heldLoc);
    for (const loc of readable) expect(out).toContain(edgeUrnOf(loc));
  });
});
