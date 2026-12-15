/** #378: warning-only reverse-edge advice on GraphQL and MCP. */
import { describe, it, expect, beforeEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { taskWarningsPlugin } from '../../modules/proj/api/graphql/taskWarningsPlugin.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

let memoryId: string;
let memoryUrn: string;
let ownerId: string;
let aId: string;
let bId: string;

const ownerCtx = async (): Promise<Context> => {
  const u = await db.user.findUniqueOrThrow({ where: { id: ownerId } });
  return { db, roles: u.roles as Context['roles'], userId: ownerId, clientId: `user:${ownerId}` };
};

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'o2803', urn: `o2803-${t}` } });
  const owner = await db.user.create({ data: { id: generateId(), githubId: 28030, githubUsername: `o2803-${t}` } });
  ownerId = owner.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
  const mem = await M.createMemory({}, { orgRef: org.id, name: `m2803-${t}` }, await ownerCtx());
  memoryId = mem.id;
  memoryUrn = mem.urn;
  const c = await ownerCtx();
  aId = (await M.createNode({}, { input: { memoryRef: memoryId, loc: 'n:a', name: 'a' } }, c)).id;
  bId = (await M.createNode({}, { input: { memoryRef: memoryId, loc: 'n:b', name: 'b' } }, c)).id;
});

describe('#378 reciprocal edge warnings', () => {
  it('GraphQL accepts the reverse edge and returns its readable counterpart in warnings', async () => {
    const c = await ownerCtx();
    const first = await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'contrasts-with' }, c);
    const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
    try {
      const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $a, targetRef: $b, name: "contrasts-with") { id } }', variables: { a: bId, b: aId } }, { contextValue: await ownerCtx() });
      if (result.body.kind !== 'single') throw new Error('unexpected response');
      expect(result.body.singleResult.errors).toBeUndefined();
      expect(result.body.singleResult.data?.createEdge).toBeTruthy();
      expect(result.body.singleResult.extensions?.warnings).toEqual([expect.objectContaining({ path: 'createEdge', code: 'edge.create.reverse-exists', edgeUrn: `hrn:edge:${memoryUrn.replace(/^hrn:mem:/, '')}:${first.loc}` })]);
    } finally { await server.stop(); }
  });

  it('MCP accepts the reverse and returns the warning', async () => {
    const c = await ownerCtx();
    await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'depends-on' }, c);
    const client = createTestableMcpServer({ userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` });
    const result = await client.callToolText('hadron_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'depends-on' });
    expect(result).toContain('Edge saved:');
    expect(result).toContain('Warning [edge.create.reverse-exists]');
    const replay = await client.callToolText('hadron_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'depends-on' });
    expect(replay).toContain('Warning [edge.create.reverse-exists]');
    expect(await db.edge.count({ where: { sourceId: bId, targetId: aId } })).toBe(1);
  });
});


describe('#378 no false or leaked warning', () => {
  it.each([
    ['different name', 'first', 'second', false],
    ['case difference', 'Relates', 'relates', false],
    ['unnamed', null, null, false],
    ['deleted reverse', 'relates', 'relates', true],
  ])('%s', async (_label, firstName, secondName, deleted) => {
    const c = await ownerCtx();
    const first = await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: firstName }, c);
    if (deleted) await db.edge.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
    try {
      const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!, $n: String) { createEdge(sourceRef: $a, targetRef: $b, name: $n) { id } }', variables: { a: bId, b: aId, n: secondName } }, { contextValue: await ownerCtx() });
      if (result.body.kind !== 'single') throw new Error('unexpected response');
      expect(result.body.singleResult.errors).toBeUndefined();
      expect(result.body.singleResult.extensions?.warnings).toBeUndefined();
    } finally { await server.stop(); }
  });
  it('omits a match the caller cannot read and suppresses lookup failures', async () => {
    const { reverseEdgeWarning } = await import('../../modules/core/lib/reverseEdgeWarning.js');
    const c = await ownerCtx();
    const first = await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'relates' }, c);
    const saved = { memoryId, loc: 'b:relates:a' };
    expect(await reverseEdgeWarning(db, bId, aId, 'relates', saved, async () => false)).toBeNull();
    expect(await reverseEdgeWarning(db, bId, aId, 'relates', saved, async () => { throw new Error('private'); })).toBeNull();
    expect(first.id).toBeTruthy();
  });
});

it('#378 scopes warnings to aliased committed fields and excludes a refused create', async () => {
  const c = await ownerCtx();
  await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'relates' }, c);
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { first: createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', variables: { a: aId, b: bId } }, { contextValue: await ownerCtx() });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    expect(result.body.singleResult.extensions?.warnings).toEqual([expect.objectContaining({ path: 'first', code: 'edge.create.reverse-exists' })]);
    const refused = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { retry: createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', variables: { a: aId, b: bId } }, { contextValue: await ownerCtx() });
    if (refused.body.kind !== 'single') throw new Error('unexpected response');
    expect(refused.body.singleResult.errors?.[0]?.extensions?.code).toBe('EDGE_LOC_CONFLICT');
    expect(refused.body.singleResult.extensions?.warnings).toBeUndefined();
  } finally { await server.stop(); }
});

it('#378 withholds a reverse edge whose own memory the caller cannot read on both surfaces', async () => {
  const stranger = await db.user.create({ data: { id: generateId(), githubId: 37899, githubUsername: 'hidden378' } });
  const hidden = await db.memory.create({ data: { id: generateId(), name: 'Hidden', urn: 'hidden378.example:private', class: 'private', userId: stranger.id, ownerUserId: stranger.id } });
  await db.edge.create({ data: { id: generateId(), memoryId: hidden.id, sourceId: aId, targetId: bId, loc: 'hidden-edge', name: 'relates' } });
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', variables: { a: aId, b: bId } }, { contextValue: await ownerCtx() });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(result.body.singleResult.extensions?.warnings).toBeUndefined();
    const client = createTestableMcpServer({ userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` });
    const output = await client.callToolText('hadron_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'relates' });
    expect(output).toContain('Edge saved:');
    expect(output).not.toContain('edge.create.reverse-exists');
    expect(output).not.toContain('hidden-edge');
  } finally { await server.stop(); }
});
