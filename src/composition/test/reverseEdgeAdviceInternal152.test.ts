/**
 * hadron-internal#152 (cor:agt:110:02 rule 6; cap V105): whether a link a node write carries is new is judged on the
 * earlier links the caller can read, on every node writer that reads the source's set before it changes it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { taskWarningsPlugin } from '../../modules/proj/api/graphql/taskWarningsPlugin.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;
type Warning = { code: string; edgeUrn?: string };

let orgId: string;
let memoryId: string;
let memoryUrn: string;
let ownerId: string;
let appId: string;
let agentId: string;
let otherAppId: string;
let aId: string;
let bId: string;
let server: ApolloServer<Context>;

const ownerCtx = async (): Promise<Context> => {
  const u = await db.user.findUniqueOrThrow({ where: { id: ownerId } });
  return { workerCredential: null, db, roles: u.roles as Context['roles'], userId: ownerId, clientId: `user:${ownerId}` };
};
const short = (urn: string) => urn.replace(/^(?:ama|hrn):mem:/, '');
const edgeUrnOf = (loc: string) => `ama:edge:${short(memoryUrn)}:${loc}`;
const nodeUrnOf = (loc: string) => `ama:node:${short(memoryUrn)}:${loc}`;
const node = async (loc: string) => (await M.createNode({}, { input: { memoryRef: memoryId, loc, name: loc } }, await ownerCtx())).id as string;

/** A link b→a in another memory, placed directly: the node already holds it when the call under test arrives. */
const heldIn = (mem: string) => db.edge.create({ data: { id: generateId(), memoryId: mem, sourceId: bId, targetId: aId, loc: '0-held', name: 'r' } });
const strangersMemory = async () => {
  const stranger = await db.user.create({ data: { id: generateId(), handle: `s-${generateId()}` } });
  return (await db.memory.create({ data: { id: generateId(), name: 'S', urn: `s152-${generateId()}.example:private`, class: 'private', userId: stranger.id, ownerUserId: stranger.id } })).id;
};
const ownMemory = async () => (await db.memory.create({ data: { id: generateId(), name: 'Own', urn: `own152-${generateId()}.example:private`, class: 'private', userId: ownerId, ownerUserId: ownerId } })).id;
/** The caller's own holding memory of ANOTHER App: in the readable pre-filter, refused by the per-link gates. */
const otherAppsMemory = async () => (await db.memory.create({ data: {
  id: generateId(), name: 'Held', urn: `held152-${generateId()}.example:private`, class: 'private', userId: ownerId, ownerUserId: ownerId,
  appId: otherAppId, userMemoryOfAgentId: agentId,
} as never })).id;

type Caller = 'plain' | 'app-selected';
const gqlCtx = async (who: Caller): Promise<Context> => who === 'plain' ? ownerCtx() : { ...(await ownerCtx()), appId, clientId: `app:${appId}` };
const mcpClient = (who: Caller) => createTestableMcpServer(who === 'plain'
  ? { workerCredential: null, userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` }
  : { workerCredential: null, userId: ownerId, roles: ['READER'], appId, clientId: `app:${appId}` } as never);

/** Each writer saves b→a (the reverse of the existing a→b) and returns the named reverse links it was advised of. */
/**
 * `advisedOnOtherAppsCopy`: whether the writer's own gate refuses an earlier copy held in the caller's memory of ANOTHER App
 * (an advised link). MCP asks `canReadMemory` first and refuses it; GraphQL's edge read admits it (hadron-internal#165: the
 * difference is only in what suppresses the advice. GraphQL's gate admits what `edge(ref:)` would show the same caller, so no
 * link is hidden by it).
 */
const WRITERS: Array<[string, boolean, (who: Caller) => Promise<string>]> = [
  ['GraphQL updateNode', false, async (who) => {
    const r = await server.executeOperation(
      { query: 'mutation($ref: String!, $edges: [NodeEdgeInput!]) { updateNode(input: { ref: $ref, edges: $edges }) { id } }', variables: { ref: bId, edges: [{ targetRef: aId, name: 'r' }] } },
      { contextValue: await gqlCtx(who) });
    if (r.body.kind !== 'single') throw new Error('unexpected response');
    expect(r.body.singleResult.errors).toBeUndefined();
    return ((r.body.singleResult.extensions?.warnings ?? []) as Warning[]).filter(w => w.code === 'edge.create.reverse-exists').map(w => w.edgeUrn).join(',');
  }],
  ...(['edges', 'addEdges'] as const).map((field): [string, boolean, (who: Caller) => Promise<string>] => [`MCP amalit_update_node ${field}`, true, async (who) => {
    const out = await mcpClient(who).callToolText('amalit_update_node', { urn: nodeUrnOf('n:b'), [field]: [{ targetUrn: nodeUrnOf('n:a'), name: 'r' }] });
    expect(out).toMatch(/^Node updated: /);
    return [...out.matchAll(/Warning \[edge\.create\.reverse-exists\][^\n]*\n {2}(\S+)/g)].map(m => m[1]).join(',');
  }]),
];

let reverseLoc: string;
beforeEach(async () => {
  await cleanDb(db);
  const t = generateId().slice(-8);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'o152', urn: `o152-${t}` } })).id;
  ownerId = (await db.user.create({ data: { id: generateId(), handle: `o152-${t}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'OWNER' } });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'A', urn: `a152-${t}` } as never })).id;
  otherAppId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'B', urn: `b152-${t}` } as never })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'ag', urn: `ag152-${t}`, organizationId: orgId } as never })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  const mem = await M.createMemory({}, { orgRef: orgId, name: `m152-${t}` }, await ownerCtx());
  memoryId = mem.id;
  memoryUrn = mem.urn;
  aId = await node('n:a');
  bId = await node('n:b');
  reverseLoc = (await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'r' }, await ownerCtx())).loc;
  server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
});
afterEach(async () => { await server.stop().catch(() => {}); });

describe.each(WRITERS)('hadron-internal#152 %s', (_label, advisedOnOtherAppsCopy, save) => {
  it('an earlier copy in a memory the caller cannot read leaves the link new: advised', async () => {
    await heldIn(await strangersMemory());
    expect(await save('plain')).toBe(edgeUrnOf(reverseLoc));
  });

  // Each surface asks its own read gate: MCP refuses another App's holding memory, GraphQL's edge read admits it.
  it('an earlier copy is judged by the gate of the surface the write came through', async () => {
    await heldIn(await otherAppsMemory());
    expect(await save('app-selected')).toBe(advisedOnOtherAppsCopy ? edgeUrnOf(reverseLoc) : '');
  });

  it('an earlier copy in another memory the caller reads means the link is not new: no advice', async () => {
    await heldIn(await ownMemory());
    expect(await save('plain')).toBe('');
  });
});

describe('hadron-internal#152 the lookup on a link the node already held', () => {
  const readable = async () => [memoryId];
  const yes = async () => true;
  const made = (heldIn: string[], loc = 'made') => ({ sourceId: bId, targetId: aId, name: 'r', memoryId, loc, heldIn });

  it('a gate that cannot answer counts the earlier link as unreadable: advised', async () => {
    const { reverseEdgeWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const out = await reverseEdgeWarnings(db, [made([memoryId])], readable, yes, async () => { throw new Error('private'); });
    expect(out.map(w => w.code)).toEqual(['edge.create.reverse-exists']);
  });

  it('links the caller already reads do not count toward the lookup limit', async () => {
    const { reverseEdgeWarnings, REVERSE_EDGE_LINK_LIMIT } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const resent = Array.from({ length: REVERSE_EDGE_LINK_LIMIT }, (_, i) => ({ ...made([memoryId], `l${i}`), name: `n${i}` }));
    const out = await reverseEdgeWarnings(db, [...resent, made([], 'fresh')], readable, yes, yes);
    expect(out.map(w => w.code)).toEqual(['edge.create.reverse-exists']);
  });

  it('earlier links the caller cannot read do count toward it: the lookup is skipped', async () => {
    const { reverseEdgeWarnings, REVERSE_EDGE_LINK_LIMIT } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const links = Array.from({ length: REVERSE_EDGE_LINK_LIMIT + 1 }, (_, i) => ({ ...made([memoryId], `l${i}`), name: i ? `n${i}` : 'r' }));
    expect(await reverseEdgeWarnings(db, links, readable, yes, async () => false)).toEqual([]);
  });

  it('the gate alone does not admit an earlier link whose memory is outside the readable set', async () => {
    const { reverseEdgeWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const out = await reverseEdgeWarnings(db, [made(['not-in-the-set'])], readable, yes, yes);
    expect(out.map(w => w.code)).toEqual(['edge.create.reverse-exists']);
  });

  it('a link sent again is not one this call made, so it is still named as the reverse of a new one', async () => {
    const { reverseEdgeWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const resent = { sourceId: aId, targetId: bId, name: 'r', memoryId, loc: reverseLoc, heldIn: [memoryId] };
    const out = await reverseEdgeWarnings(db, [resent, made([], 'fresh')], readable, yes, yes);
    expect(out).toEqual([expect.objectContaining({ edgeUrn: edgeUrnOf(reverseLoc) })]);
  });
});
