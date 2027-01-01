/**
 * hadron-internal#165 (follow-ups of #152; cor:agt:110:02 rule 6 and 7): pins for the reverse-link advice on a link the
 * node already held. Each pin names the mutant it turns red.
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
import {
  REVERSE_EDGE_GATE_UNANSWERED_EVENT, REVERSE_EDGE_LINK_LIMIT, REVERSE_EDGE_SKIPPED_EVENT, reverseEdgeWarnings, type WrittenLink,
} from '../../modules/core/lib/reverseEdgeWarning.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;
type Warning = { code: string; edgeUrn?: string };

let orgId: string;
let memoryId: string;
let memoryUrn: string;
let ownerId: string;
let aId: string;
let bId: string;
let reverseLoc: string;
let server: ApolloServer<Context>;

const ownerCtx = async (): Promise<Context> => {
  const u = await db.user.findUniqueOrThrow({ where: { id: ownerId } });
  return { workerCredential: null, db, roles: u.roles as Context['roles'], userId: ownerId, clientId: `user:${ownerId}` };
};
const short = (urn: string) => urn.replace(/^(?:ama|hrn):mem:/, '');
const edgeUrnOf = (loc: string) => `ama:edge:${short(memoryUrn)}:${loc}`;
const nodeUrnOf = (loc: string) => `ama:node:${short(memoryUrn)}:${loc}`;
const node = async (loc: string) => (await M.createNode({}, { input: { memoryRef: memoryId, loc, name: loc } }, await ownerCtx())).id as string;
const held = (mem: string, name: string | null = 'r', loc = '0-held') =>
  db.edge.create({ data: { id: generateId(), memoryId: mem, sourceId: bId, targetId: aId, loc, name } });
const ownMemory = async () => (await db.memory.create({ data: { id: generateId(), name: 'Own', urn: `own165-${generateId()}.example:private`, class: 'private', userId: ownerId, ownerUserId: ownerId } })).id;
const strangersMemory = async () => {
  const stranger = await db.user.create({ data: { id: generateId(), handle: `s-${generateId()}` } });
  return (await db.memory.create({ data: { id: generateId(), name: 'S', urn: `s165-${generateId()}.example:private`, class: 'private', userId: stranger.id, ownerUserId: stranger.id } })).id;
};

const UPDATE = 'mutation($ref: String!, $edges: [NodeEdgeInput!]) { updateNode(input: { ref: $ref, edges: $edges }) { id } }';
const gqlSave = async (edges: unknown[] = [{ targetRef: aId, name: 'r' }]): Promise<string> => {
  const r = await server.executeOperation({ query: UPDATE, variables: { ref: bId, edges } }, { contextValue: await ownerCtx() });
  if (r.body.kind !== 'single') throw new Error('unexpected response');
  expect(r.body.singleResult.errors).toBeUndefined();
  return ((r.body.singleResult.extensions?.warnings ?? []) as Warning[]).filter(w => w.code === 'edge.create.reverse-exists').map(w => w.edgeUrn).join(',');
};
const mcpSave = async (): Promise<string> => {
  const out = await createTestableMcpServer({ workerCredential: null, userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` })
    .callToolText('amalit_update_node', { urn: nodeUrnOf('n:b'), edges: [{ targetUrn: nodeUrnOf('n:a'), name: 'r' }] });
  expect(out).toMatch(/^Node updated: /);
  return [...out.matchAll(/Warning \[edge\.create\.reverse-exists\][^\n]*\n {2}(\S+)/g)].map(m => m[1]).join(',');
};

beforeEach(async () => {
  await cleanDb(db);
  const t = generateId().slice(-8);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'o165', urn: `o165-${t}` } })).id;
  ownerId = (await db.user.create({ data: { id: generateId(), handle: `o165-${t}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'OWNER' } });
  const mem = await M.createMemory({}, { orgRef: orgId, name: `m165-${t}` }, await ownerCtx());
  memoryId = mem.id;
  memoryUrn = mem.urn;
  aId = await node('n:a');
  bId = await node('n:b');
  reverseLoc = (await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'r' }, await ownerCtx())).loc;
  server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
});
afterEach(async () => { vi.restoreAllMocks(); await server.stop().catch(() => {}); });

// BLIND F5: held in several memories, an unreadable one then a readable one: the readable one decides (both writers that replace the set).
// The surfaces' own gates on an earlier link are isolated in src/modules/core/test/reverseEdgeGateIsolation165.test.ts (SEC F1, SEC F2).
describe.each([
  ['GraphQL updateNode', () => gqlSave()],
  ['MCP amalit_update_node edges', () => mcpSave()],
] as const)('hadron-internal#165 %s', (_label, save) => {
  it('held in several memories, an unreadable one then a readable one: not new', async () => {
    await held(await strangersMemory(), 'r', '0-held-a');
    await held(await ownMemory(), 'r', '0-held-b');
    expect(await save()).toBe('');
  });

  it('held only in a memory the caller cannot read: advised', async () => {
    await held(await strangersMemory());
    expect(await save()).toBe(edgeUrnOf(reverseLoc));
  });
});

describe('hadron-internal#165 the lookup on links the node already held', () => {
  const readable = async () => [memoryId, 'm-other', 'm-third'];
  const yes = async () => true;
  const no = async () => false;
  const made = (heldIn: string[], loc = 'made', name: string | null = 'r'): WrittenLink => ({ sourceId: bId, targetId: aId, name, memoryId, loc, heldIn });
  const warned = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
  const events = (spy: ReturnType<typeof warned>) => spy.mock.calls.map(c => c[0]);
  const UNAVAILABLE = JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' });

  // BLIND F5. Mutant: the answer cache is dropped: the gate is asked once per link instead of once per memory combination.
  it('the gate answer is kept per combination of memories', async () => {
    const asked: string[] = [];
    const out = await reverseEdgeWarnings(db, [made([memoryId], 'l1', 'r'), made([memoryId], 'l2', 's')], readable, yes,
      async (_tx, m) => { asked.push(m.edge); return false; });
    expect(asked).toEqual([memoryId]);
    expect(out.map(w => w.code)).toEqual(['edge.create.reverse-exists']);
  });

  // BLIND F5. Mutant: the deadline check before a gate call is deleted: the second ask runs (the clock is back by then) and the
  // advice is given. The later deadline checks alone cannot tell, so the fake clock returns on a second ask.
  it('a lookup past its time gives no advice and logs the unavailable event', async () => {
    const spy = warned();
    const real = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    const out = await reverseEdgeWarnings(db, [made([memoryId, 'm-other'])], readable, yes, async () => { skew = skew ? 0 : 3500; return false; });
    expect(out).toEqual([]);
    expect(events(spy)).toEqual([UNAVAILABLE]);
  });

  // BLIND F5. Mutant: the `!link.name` guard is deleted: a nameless link is advised against a nameless reverse link.
  it('a link with no name never warns, though the node held one and a nameless reverse link exists', async () => {
    await db.edge.create({ data: { id: generateId(), memoryId, sourceId: aId, targetId: bId, loc: '0-nameless', name: null } });
    let asked = 0;
    expect(await reverseEdgeWarnings(db, [made([memoryId], 'nl', null), made([], 'nl2', null)], readable, yes, async () => { asked++; return false; })).toEqual([]);
    expect(asked).toBe(0);
  });

  // BLIND F5. Mutant: `deletedAt: null` is dropped from `liveOutgoingLinks`: a removed link still counts as held.
  it('an earlier link that was removed (a tombstone) does not make the link already held: advised', async () => {
    const own = await ownMemory();
    await db.edge.update({ where: { loc_memoryId: { loc: (await held(own)).loc, memoryId: own } }, data: { deletedAt: new Date() } });
    expect(await gqlSave()).toBe(edgeUrnOf(reverseLoc));
  });

  // BLIND F5, remove then add back across two calls.
  it('a link removed and then written again is new: advised', async () => {
    await held(await ownMemory());
    expect(await gqlSave()).toBe('');
    await gqlSave([]);
    expect(await gqlSave()).toBe(edgeUrnOf(reverseLoc));
  });

  // BLIND F5. Mutant: the skipped event is not logged.
  it('too many links that were already held skip the lookup with the skipped event, before any gate call', async () => {
    const spy = warned();
    const links = Array.from({ length: REVERSE_EDGE_LINK_LIMIT + 1 }, (_, i) => made([memoryId], `l${i}`, `n${i}`));
    let asked = 0;
    expect(await reverseEdgeWarnings(db, links, readable, yes, async () => { asked++; return false; })).toEqual([]);
    expect(asked).toBe(0);
    expect(events(spy)).toEqual([REVERSE_EDGE_SKIPPED_EVENT]);
  });

  it('too many new links skip the lookup with the skipped event', async () => {
    const spy = warned();
    const links = Array.from({ length: REVERSE_EDGE_LINK_LIMIT + 1 }, (_, i) => made([], `l${i}`, `n${i}`));
    expect(await reverseEdgeWarnings(db, links, readable, yes, yes)).toEqual([]);
    expect(events(spy)).toEqual([REVERSE_EDGE_SKIPPED_EVENT]);
  });

  // BLIND F1. Mutant: the catch logs nothing (red), or logs the error's message (red on the exact-event check).
  it('a gate that throws logs one fixed event with no ids or text, and counts the earlier link as unreadable', async () => {
    const spy = warned();
    const out = await reverseEdgeWarnings(db, [made([memoryId])], readable, yes, async () => { throw new Error(`secret ${memoryId} ${aId}`); });
    expect(out.map(w => w.code)).toEqual(['edge.create.reverse-exists']);
    expect(spy.mock.calls).toEqual([[REVERSE_EDGE_GATE_UNANSWERED_EVENT]]);
    const logged = JSON.stringify(spy.mock.calls);
    for (const leak of ['secret', memoryId, aId, bId]) expect(logged).not.toContain(leak);
  });

  // BLIND F1 (the documented answer). A database error aborts the surrounding transaction, so the next statement fails
  // and the call gives no advice: the gate event, then the unavailable event.
  it('a gate whose own query fails aborts the transaction: no advice, the gate event then the unavailable event', async () => {
    const spy = warned();
    const out = await reverseEdgeWarnings(db, [made([memoryId])], readable, yes, async (tx) => { await tx.$queryRaw`SELECT 1 / 0`; return true; });
    expect(out).toEqual([]);
    expect(events(spy)).toEqual([REVERSE_EDGE_GATE_UNANSWERED_EVENT, UNAVAILABLE]);
  });
});
