/** #378: warning-only reverse-edge advice on GraphQL and MCP. */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { taskWarningsPlugin } from '../../modules/proj/api/graphql/taskWarningsPlugin.js';
import { edgeQueries } from '../../modules/core/api/graphql/schema/resolvers.query.edge.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { remedyOf } from '../../modules/core/lib/nodeAdviceRemedy.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

let memoryId: string;
let memoryUrn: string;
let ownerId: string;
let aId: string;
let bId: string;

const ownerCtx = async (): Promise<Context> => {
  const u = await db.user.findUniqueOrThrow({ where: { id: ownerId } });
  return { workerCredential: null, db, roles: u.roles as Context['roles'], userId: ownerId, clientId: `user:${ownerId}` };
};

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'o2803', urn: `o2803-${t}` } });
  const owner = await db.user.create({ data: { id: generateId(), handle: `owner-${t}` } });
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
      expect(result.body.singleResult.extensions?.warnings).toEqual([expect.objectContaining({ path: 'createEdge', code: 'edge.create.reverse-exists', edgeUrn: `ama:edge:${memoryUrn.replace(/^(?:ama|hrn):mem:/, '')}:${first.loc}` })]);
    } finally { await server.stop(); }
  });

  it('MCP accepts the reverse and returns the warning', async () => {
    const c = await ownerCtx();
    await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'depends-on' }, c);
    const client = createTestableMcpServer({ workerCredential: null, userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` });
    const result = await client.callToolText('amalit_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'depends-on' });
    expect(result).toContain('Edge saved:');
    expect(result).toContain('Warning [edge.create.reverse-exists]');
    // #8910: the single-edge door prints the remedy too (it once rendered the warning by hand, without it).
    expect(result).toContain(`\nRemedy: ${remedyOf('edge.create.reverse-exists')}`);
    const replay = await client.callToolText('amalit_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'depends-on' });
    expect(replay).toContain('Warning [edge.create.reverse-exists]');
    expect(replay).toContain(`\nRemedy: ${remedyOf('edge.create.reverse-exists')}`);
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
    expect(await reverseEdgeWarning(db, bId, aId, 'relates', saved, async () => [memoryId], async () => false)).toBeNull();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await reverseEdgeWarning(db, bId, aId, 'relates', saved, async () => [memoryId], async () => { throw new Error('private'); })).toBeNull();
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    } finally { log.mockRestore(); }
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
  const stranger = await db.user.create({ data: { id: generateId(), handle: 'hidden378' } });
  const hidden = await db.memory.create({ data: { id: generateId(), name: 'Hidden', urn: 'hidden378.example:private', class: 'private', userId: stranger.id, ownerUserId: stranger.id } });
  await db.edge.create({ data: { id: generateId(), memoryId: hidden.id, sourceId: aId, targetId: bId, loc: 'hidden-edge', name: 'relates' } });
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', variables: { a: aId, b: bId } }, { contextValue: await ownerCtx() });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(result.body.singleResult.extensions?.warnings).toBeUndefined();
    const client = createTestableMcpServer({ workerCredential: null, userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` });
    const output = await client.callToolText('amalit_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'relates' });
    expect(output).toContain('Edge saved:');
    expect(output).not.toContain('edge.create.reverse-exists');
    expect(output).not.toContain('hidden-edge');
  } finally { await server.stop(); }
});

it('#378 an unreadable first match does not hide a later readable reverse edge', async () => {
  const stranger = await db.user.create({ data: { id: generateId(), handle: 'other-378' } });
  const hidden = await db.memory.create({ data: { id: generateId(), name: 'Hidden', urn: 'hidden378.example:private', class: 'private', userId: stranger.id, ownerUserId: stranger.id } });
  await db.edge.create({ data: { id: generateId(), memoryId: hidden.id, sourceId: aId, targetId: bId, loc: '0-hidden', name: 'relates' } });
  const visible = await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'relates' }, await ownerCtx());
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', variables: { a: aId, b: bId } }, { contextValue: await ownerCtx() });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(result.body.singleResult.extensions?.warnings).toEqual([expect.objectContaining({ code: 'edge.create.reverse-exists', edgeUrn: `ama:edge:${memoryUrn.replace(/^(?:ama|hrn):mem:/, '')}:${visible.loc}` })]);
    const client = createTestableMcpServer({ workerCredential: null, userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` });
    const output = await client.callToolText('amalit_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'relates' });
    expect(output).toContain(visible.loc);
    expect(output).toContain('Warning [edge.create.reverse-exists]');
    expect(output).not.toContain('0-hidden');
  } finally { await server.stop(); }
});

it('#378 filters many unreadable matches before per-edge checks', async () => {
  const stranger = await db.user.create({ data: { id: generateId(), handle: 'other-pages-378' } });
  const hidden = await db.memory.create({ data: { id: generateId(), name: 'Hidden', urn: 'hidden378.example:pages', class: 'private', userId: stranger.id, ownerUserId: stranger.id } });
  await db.edge.createMany({ data: Array.from({ length: 65 }, (_, i) => ({ id: generateId(), memoryId: hidden.id, sourceId: aId, targetId: bId, loc: `0-hidden:${String(i).padStart(3, '0')}`, name: 'relates' })) });
  const visible = await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'relates' }, await ownerCtx());
  const gate = vi.spyOn(edgeQueries, 'edge');
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', variables: { a: aId, b: bId } }, { contextValue: await ownerCtx() });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(gate.mock.calls.length).toBeLessThanOrEqual(1);
    expect(result.body.singleResult.extensions?.warnings).toEqual([expect.objectContaining({ edgeUrn: `ama:edge:${memoryUrn.replace(/^(?:ama|hrn):mem:/, '')}:${visible.loc}` })]);
  } finally { gate.mockRestore(); await server.stop(); }
}, 30000);

it('#378 warns a non-owner contributor about a readable cross-memory reverse on both surfaces', async () => {
  const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
  const contributor = await db.user.create({ data: { id: generateId(), handle: 'contributor-378', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: memory.organizationId!, userId: contributor.id, role: 'CONTRIBUTOR' } });
  const otherMemory = await M.createMemory({}, { orgRef: memory.organizationId, name: 'other-378' }, await ownerCtx());
  const otherNode = await M.createNode({}, { input: { memoryRef: otherMemory.id, loc: 'other:b', name: 'B' } }, await ownerCtx());
  const reverse = await M.createEdge({}, { sourceRef: aId, targetRef: otherNode.id, name: 'relates' }, await ownerCtx());
  const ctx = { db, userId: contributor.id, roles: ['READER'], clientId: `user:${contributor.id}` } as Context;
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', variables: { a: aId, b: otherNode.id } }, { contextValue: ctx });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(result.body.singleResult.extensions?.warnings).toEqual([expect.objectContaining({ edgeUrn: `ama:edge:${memoryUrn.replace(/^(?:ama|hrn):mem:/, '')}:${reverse.loc}` })]);
    const client = createTestableMcpServer({ workerCredential: null, userId: contributor.id, roles: ['READER'], clientId: `user:${contributor.id}` });
    const output = await client.callToolText('amalit_create_edge', { sourceUrn: otherNode.id, targetUrn: aId, name: 'relates' });
    expect(output).toContain('Warning [edge.create.reverse-exists]');
    expect(output).toContain(reverse.loc);
  } finally { await server.stop(); }
});

it('#378 direct calls have no response warning and a reused context does not retain one', async () => {
  const { takeReverseEdgeWarnings } = await import('../../modules/core/lib/reverseEdgeWarning.js');
  const ctx = await ownerCtx();
  await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'direct' }, ctx);
  const direct = await M.createEdge({}, { sourceRef: bId, targetRef: aId, name: 'direct' }, ctx);
  expect(takeReverseEdgeWarnings(direct)).toEqual([]); // #6948: the carrier holds a list
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const query = 'mutation($a: ID!, $b: ID!, $name: String!) { createEdge(sourceRef: $a, targetRef: $b, name: $name) { id } }';
    const run = async (a: string, b: string, name: string) => {
      const result = await server.executeOperation({ query, variables: { a, b, name } }, { contextValue: ctx });
      if (result.body.kind !== 'single') throw new Error('unexpected response');
      return result.body.singleResult;
    };
    expect((await run(aId, bId, 'fresh')).errors).toBeUndefined();
    expect((await run(bId, aId, 'fresh')).extensions?.warnings).toHaveLength(1);
    expect((await run(aId, bId, 'no-reverse')).extensions?.warnings).toBeUndefined();
  } finally { await server.stop(); }
});

it('#378 concurrent operations sharing a context keep response warnings separate', async () => {
  const ctx = await ownerCtx();
  await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'concurrent' }, ctx);
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const query = 'mutation($a: ID!, $b: ID!, $name: String!) { createEdge(sourceRef: $b, targetRef: $a, name: $name) { id } }';
    const [warned, quiet] = await Promise.all(['concurrent', 'unrelated'].map(name =>
      server.executeOperation({ query, variables: { a: aId, b: bId, name } }, { contextValue: ctx })));
    if (warned.body.kind !== 'single' || quiet.body.kind !== 'single') throw new Error('unexpected response');
    expect(warned.body.singleResult.errors).toBeUndefined();
    expect(quiet.body.singleResult.errors).toBeUndefined();
    expect(warned.body.singleResult.extensions?.warnings).toEqual([expect.objectContaining({ code: 'edge.create.reverse-exists' })]);
    expect(quiet.body.singleResult.extensions?.warnings).toBeUndefined();
  } finally { await server.stop(); }
});

it('#378 does not warn about the newly created self-edge but does warn about a distinct existing one', async () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const query = 'mutation($a: ID!, $loc: String!) { createEdge(sourceRef: $a, targetRef: $a, name: "self", loc: $loc) { id } }';
    const run = async (loc: string) => {
      const result = await server.executeOperation({ query, variables: { a: aId, loc } }, { contextValue: await ownerCtx() });
      if (result.body.kind !== 'single') throw new Error('unexpected response');
      return result.body.singleResult;
    };
    const first = await run('self:first');
    expect(first.errors).toBeUndefined();
    expect(first.extensions?.warnings).toBeUndefined();
    const second = await run('self:second');
    expect(second.errors).toBeUndefined();
    expect(second.extensions?.warnings).toEqual([expect.objectContaining({ edgeUrn: `ama:edge:${memoryUrn.replace(/^(?:ama|hrn):mem:/, '')}:self:first` })]);
  } finally { await server.stop(); }
});

it('#378 an advisory lookup failure cannot undo a committed GraphQL edge', async () => {
  const ctx = await ownerCtx();
  await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'failure' }, ctx);
  const originalTransaction = db.$transaction.bind(db);
  const lookup = vi.spyOn(db, '$transaction').mockImplementation(((fn: unknown, options?: { timeout?: number }) => {
    if (options?.timeout === 4000) return Promise.reject(new Error('sensitive database detail'));
    return originalTransaction(fn as never, options as never);
  }) as typeof db.$transaction);
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
  try {
    const result = await server.executeOperation({ query: 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "failure") { id } }', variables: { a: aId, b: bId } }, { contextValue: ctx });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(result.body.singleResult.extensions?.warnings).toBeUndefined();
    expect(await db.edge.count({ where: { sourceId: bId, targetId: aId, name: 'failure' } })).toBe(1);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
    expect(lookup).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: 4000 }));
    expect(JSON.stringify(log.mock.calls)).not.toContain('sensitive database detail');
  } finally { lookup.mockRestore(); log.mockRestore(); await server.stop(); }
});

it('#378 an advisory read that exceeds its database budget returns no warning', async () => {
  const { reverseEdgeWarning } = await import('../../modules/core/lib/reverseEdgeWarning.js');
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const gate = vi.fn(async () => true);
  let entered = false;
  let statementTimeout = '';
  const started = Date.now();
  try {
    const result = await reverseEdgeWarning(db, bId, aId, 'bounded', { memoryId, loc: 'saved' }, async tx => {
      entered = true;
      const settings = await tx.$queryRaw<Array<{ statement_timeout: string }>>`SHOW statement_timeout`;
      statementTimeout = settings[0].statement_timeout;
      await tx.$executeRaw`SELECT pg_sleep(5)`;
      return [memoryId];
    }, gate);
    expect(result).toBeNull();
    expect(entered).toBe(true);
    expect(statementTimeout).toBe('3s');
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
    expect(gate).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
  } finally { log.mockRestore(); }
}, 15000);

// #6775: pins for the defense-in-depth checks of the reverse-edge warning. Each is red under the mutation named in its comment.
describe('#6775 reverse-edge warning pins', () => {
  type Saved = { memoryId: string; loc: string };
  const lookup = async () => (await import('../../modules/core/lib/reverseEdgeWarning.js')).reverseEdgeWarning;
  const strangerMemory = async (handle: string, urn: string, over: Record<string, unknown> = {}) => {
    const stranger = await db.user.create({ data: { id: generateId(), handle } });
    return db.memory.create({ data: { id: generateId(), name: handle, urn, class: 'private', userId: stranger.id, ownerUserId: stranger.id, ...over } });
  };
  const run = async (server: ApolloServer<Context>, query: string, variables: Record<string, unknown>, contextValue?: Context) => {
    const result = await server.executeOperation({ query, variables }, { contextValue: contextValue ?? await ownerCtx() });
    if (result.body.kind !== 'single') throw new Error('unexpected response');
    return result.body.singleResult;
  };
  const fresh = (): Saved => ({ memoryId, loc: 'saved:6775' });

  // Mutation: drop `deletedAt: null` from the candidate `where`.
  it('F1: a soft-deleted reverse edge is not a candidate, whatever the gate says', async () => {
    const reverse = await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'relates' }, await ownerCtx());
    await db.edge.update({ where: { id: reverse.id }, data: { deletedAt: new Date() } });
    const canRead = vi.fn(async () => true);
    expect(await (await lookup())(db, bId, aId, 'relates', fresh(), async () => [memoryId], canRead)).toBeNull();
    expect(canRead).not.toHaveBeenCalled();
  });

  // Mutation: drop the `.filter(warning => !failedWrites.has(warning.path))` in taskWarningsPlugin.
  it('F2: a createEdge whose response root is nulled by a nested field error carries no edge warning', async () => {
    await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'relates' }, await ownerCtx());
    const failing = { ...resolvers, Edge: { ...(resolvers as unknown as { Edge?: object }).Edge, id: () => { throw new Error('nested failure'); } } };
    const server = new ApolloServer<Context>({ typeDefs, resolvers: failing as never, plugins: [taskWarningsPlugin] });
    try {
      const body = await run(server, 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }', { a: aId, b: bId });
      expect(body.errors?.length).toBeGreaterThan(0);
      expect(body.data == null).toBe(true);
      // The write itself committed, so the lookup did produce advice for it; only the carrier withholds it.
      expect(await db.edge.count({ where: { sourceId: bId, targetId: aId, name: 'relates' } })).toBe(1);
      expect(body.extensions?.warnings).toBeUndefined();
    } finally { await server.stop(); }
  });

  // Mutation: at both GraphQL callbacks, use `ctx` (with `db: tx`) instead of `withoutRequestCaches(ctx, tx)`.
  it('F3: request caches that allow a memory the database does not never produce a warning', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'o6775', urn: `o6775-${generateId().toLowerCase()}` } });
    const foreign = await db.memory.create({ data: { id: generateId(), name: 'foreign6775', urn: `${org.urn}:foreign`, class: 'knowledge', organizationId: org.id } });
    await db.edge.create({ data: { id: generateId(), memoryId: foreign.id, sourceId: aId, targetId: bId, loc: 'foreign-edge', name: 'relates' } });
    const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
    try {
      const query = 'mutation($a: ID!, $b: ID!) { createEdge(sourceRef: $b, targetRef: $a, name: "relates") { id } }';
      const poisoned = { ...await ownerCtx(), appDerivedMemoryIdCache: Promise.resolve([foreign.id]), memoryReadCache: new Map([[foreign.id, Promise.resolve(true)]]) } as Context;
      const body = await run(server, query, { a: aId, b: bId }, poisoned);
      expect(body.errors).toBeUndefined();
      expect(body.data?.createEdge).toBeTruthy();
      expect(body.extensions?.warnings).toBeUndefined();
    } finally { await server.stop(); }
  });

  // Mutation: drop `edge.memory.deletedAt ||`.
  it('F4: a live reverse edge in a soft-deleted memory is withheld even when the gate allows it', async () => {
    const gone = await strangerMemory('gone6775', 'gone6775.example:m', { deletedAt: new Date() });
    await db.edge.create({ data: { id: generateId(), memoryId: gone.id, sourceId: aId, targetId: bId, loc: 'in-deleted-memory', name: 'relates' } });
    const canRead = vi.fn(async () => true);
    expect(await (await lookup())(db, bId, aId, 'relates', fresh(), async () => [gone.id], canRead)).toBeNull();
    expect(canRead).not.toHaveBeenCalled();
  });

  // Mutation: drop the `canReadMemory` line in the writer's `canRead` callback (core/mcp/edgeWriters.ts).
  it('F5: MCP withholds a reverse edge whose memory canReadMemory denies, though the edge gate allows it', async () => {
    const accessControl = await import('../../modules/core/mcp/access-control.js');
    const third = await M.createMemory({}, { orgRef: (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).organizationId, name: 'third6775' }, await ownerCtx());
    await db.edge.create({ data: { id: generateId(), memoryId: third.id, sourceId: aId, targetId: bId, loc: 'third-edge', name: 'relates' } });
    const original = accessControl.canReadMemory;
    const deniedFor: string[] = [];
    const spy = vi.spyOn(accessControl, 'canReadMemory').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (args[2] === third.id) { deniedFor.push(args[2]); return false; }
      return original(...args);
    });
    const gate = vi.spyOn(edgeQueries, 'edge').mockResolvedValue({ id: 'allowed' } as never);
    try {
      const client = createTestableMcpServer({ workerCredential: null, userId: ownerId, roles: ['READER'], clientId: `user:${ownerId}` });
      const output = await client.callToolText('amalit_create_edge', { sourceUrn: bId, targetUrn: aId, name: 'relates' });
      expect(output).toContain('Edge saved:');
      expect(output).not.toContain('edge.create.reverse-exists');
      expect(output).not.toContain('third-edge');
      expect(deniedFor.length).toBeGreaterThan(0);
    } finally { spy.mockRestore(); gate.mockRestore(); }
  });

  // Mutation: drop the `{ loc: after.loc, id: { gt: after.id } }` branch of the seek filter.
  it('LOCAL F3: the seek reaches an edge that shares its loc with the last edge of the previous page', async () => {
    const stranger = await db.user.create({ data: { id: generateId(), handle: 'tie6775' } });
    const mems = Array.from({ length: 65 }, () => generateId());
    await db.memory.createMany({ data: mems.map((id, i) => ({ id, name: `tie-${i}`, urn: `tie6775.example:m${i}`, class: 'private', userId: stranger.id, ownerUserId: stranger.id })) });
    const edges = mems.map(m => ({ id: generateId(), memoryId: m, sourceId: aId, targetId: bId, loc: 'tie', name: 'relates' }));
    await db.edge.createMany({ data: edges });
    const lastId = edges.map(e => e.id).sort().pop()!;
    const lastMemory = edges.find(e => e.id === lastId)!.memoryId;
    const canRead = vi.fn(async (_tx: unknown, id: string) => id === lastId);
    const warning = await (await lookup())(db, bId, aId, 'relates', fresh(), async () => mems, canRead as never);
    expect(warning).toEqual(expect.objectContaining({ code: 'edge.create.reverse-exists', edgeUrn: expect.stringContaining('tie6775.example:m') }));
    expect(canRead).toHaveBeenCalledTimes(65);
    expect(warning?.edgeUrn).toContain(`:m${mems.indexOf(lastMemory)}`);
  });

  // Mutation: drop `.slice(0, MAX_WARNINGS_PER_RESPONSE)` in taskWarningsPlugin.
  it('LOCAL F4: 21 aliased createEdge fields that each warn yield 20 warnings', async () => {
    await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'cap' }, await ownerCtx());
    const aliases = Array.from({ length: 21 }, (_, i) => `e${i}: createEdge(sourceRef: $b, targetRef: $a, name: "cap", loc: "cap:${i}") { id }`);
    const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });
    try {
      const body = await run(server, `mutation($a: ID!, $b: ID!) { ${aliases.join(' ')} }`, { a: aId, b: bId });
      expect(body.errors).toBeUndefined();
      expect(await db.edge.count({ where: { sourceId: bId, targetId: aId, name: 'cap' } })).toBe(21);
      expect(body.extensions?.warnings).toHaveLength(20);
    } finally { await server.stop(); }
  }, 30000);

  const skewedClock = () => {
    const real = Date.now.bind(Date);
    let skew = 0;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    return { advance: (ms: number) => { skew += ms; }, restore: () => spy.mockRestore() };
  };
  const candidates = async (n: number) => {
    await db.edge.createMany({ data: Array.from({ length: n }, (_, i) => ({ id: generateId(), memoryId, sourceId: aId, targetId: bId, loc: `cand:${String(i).padStart(3, '0')}`, name: 'relates' })) });
  };

  // Mutation: drop the deadline check inside the candidate loop.
  it('SECURITY F1: a deadline passed between two gate calls stops the lookup before the second call', async () => {
    await candidates(2);
    const clock = skewedClock();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    try {
      const result = await (await lookup())(db, bId, aId, 'relates', fresh(), async () => [memoryId], async () => {
        calls += 1;
        if (calls === 1) { clock.advance(10_000); return false; }
        return true;
      });
      expect(result).toBeNull();
      expect(calls).toBe(1);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
    } finally { clock.restore(); log.mockRestore(); }
  });

  // Mutation: drop the deadline check at the top of the page loop.
  it('SECURITY F1: a deadline passed during the last candidate of a full page ends the lookup with the unavailable event', async () => {
    await candidates(64);
    const clock = skewedClock();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    try {
      const result = await (await lookup())(db, bId, aId, 'relates', fresh(), async () => [memoryId], async () => {
        calls += 1;
        if (calls === 64) clock.advance(10_000);
        return false;
      });
      expect(result).toBeNull();
      expect(calls).toBe(64);
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'edge.create.reverse_warning.unavailable' }));
    } finally { clock.restore(); log.mockRestore(); }
  });
});
