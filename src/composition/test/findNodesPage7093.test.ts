/**
 * #7093 — two things a `findNodes` page does for a list such as the portal's Task Nodes page.
 *
 * It loads a hit's edges, and the whole node at the far end of each, only for a selection that asks for that edge list:
 * `Node.outgoingEdges` and `Node.incomingEdges` answer from those rows, and a list that selects neither used to load both
 * for every hit and drop them. And the envelope says whether more rows exist (`hasMore`,
 * hrn:node:hadronmemory.com:specs:cor:api:120:04), so a client need not ask for a row past the page to find out.
 *
 * Asked through the assembled schema, on a client that reports each SQL statement.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';

const SLOW_MS = 120_000;
const ORG = 'org7093';
const USER = 'user7093';
const MEMORY = '70930000000000000000000000000001';
const OTHER = '70930000000000000000000000000002';

const logged = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let statements: string[] = [];
logged.$on('query', (event) => { statements.push(event.query); });
/** Query events arrive after the answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));
const onEdges = () => statements.filter((sql) => /FROM "public"\."edges"/.test(sql));
const byEnd = (end: 'source_id' | 'target_id') => onEdges().filter((sql) => sql.includes(`"edges"."${end}" IN`)).length;

const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });
const context = () => ({ userId: USER, roles: ['READER'], credentialStatus: 'authenticated', db: logged }) as unknown as Context;

async function ask(query: string, variables: Record<string, unknown> = {}) {
  await settle();
  statements = [];
  const response = await server.executeOperation({ query, variables }, { contextValue: context() });
  if (response.body.kind !== 'single') throw new Error('incremental response');
  await settle();
  expect(response.body.singleResult.errors).toBeUndefined();
  return (response.body.singleResult.data as { findNodes: { hits: Array<{ node: Record<string, any> }>; hasMore: boolean | null; reason: string | null } }).findNodes;
}

/** The runnable nodes of the memory, as the portal's Task Nodes page asks for them, with `selection` on each hit's node. */
const runnable = (selection: string, fragments = '', envelope = '') => `
  query Runnable($limit: Int, $offset: Int) {
    findNodes(filter: { memoryRefs: ["${MEMORY}"], isRunnable: true }, limit: $limit, offset: $offset) {
      ${envelope}
      hits { node { ${selection} } }
    }
  }
  ${fragments}`;
const PORTAL = 'id memoryId loc name description nodeType properties memory { id urn name }';
const OUT = 'outgoingEdges { id name target { id loc } }';
const IN = 'incomingEdges { id name source { id loc } }';

beforeAll(async () => {
  await cleanDb(db);
  await db.user.create({ data: { id: USER, handle: 'reader7093', name: 'Reader', email: 'reader7093@test.invalid', roles: ['READER'] } });
  await db.organization.create({ data: { id: ORG, urn: 'org7093', name: 'Org 7093' } });
  await db.orgMember.create({ data: { organizationId: ORG, userId: USER, role: 'CONTRIBUTOR' } });
  for (const [id, name] of [[MEMORY, 'tasks'], [OTHER, 'other']] as const) {
    await db.memory.create({ data: { id, organizationId: ORG, urn: `org7093:${name}`, name, class: 'knowledge', visibility: 'ORGANIZATION' } });
  }
  // Five runnable nodes t1 to t5, in loc order, three of them about a zebra; one plain node; one runnable node elsewhere.
  for (let i = 1; i <= 5; i++) {
    await db.node.create({ data: {
      id: `t${i}n7093`, memoryId: MEMORY, loc: `tasks:t${i}`, name: `Task ${i}`, isRunnable: true, role: 'task',
      content: i <= 3 ? `How to feed the zebra, part ${i}.` : `Something else, part ${i}.`,
    } });
  }
  await db.node.create({ data: { id: 'plain7093', memoryId: MEMORY, loc: 'tasks:zz-plain', name: 'Plain', content: 'Not runnable.' } });
  await db.node.create({ data: { id: 'far7093', memoryId: OTHER, loc: 'tasks:far', name: 'Far', isRunnable: true, role: 'task', content: 'In another memory.' } });
  // t1 -> t2, and plain -> t1: so t1 has one outgoing and one incoming edge.
  await db.edge.create({ data: { id: 'out7093', memoryId: MEMORY, loc: 'tasks:t1:next', sourceId: 't1n7093', targetId: 't2n7093', name: 'next' } });
  await db.edge.create({ data: { id: 'in7093', memoryId: MEMORY, loc: 'tasks:zz-plain:see', sourceId: 'plain7093', targetId: 't1n7093', name: 'see' } });
}, SLOW_MS);

afterAll(async () => {
  await server.stop();
  await logged.$disconnect();
});

describe('#7093 a findNodes page loads only the edge lists its selection asks for', () => {
  it('the Task Nodes selection, which names no edge list, reads no edge', async () => {
    const page = await ask(runnable(PORTAL), { limit: 200 });
    expect(page.hits.map((h) => h.node.loc)).toEqual(['tasks:t1', 'tasks:t2', 'tasks:t3', 'tasks:t4', 'tasks:t5']);
    expect(page.hits[0]!.node.memory).toEqual({ id: MEMORY, urn: 'hrn:mem:org7093:tasks', name: 'tasks' });
    expect(onEdges()).toEqual([]);
  }, SLOW_MS);

  it('a selection that names one edge list reads that list alone, and answers it', async () => {
    const out = await ask(runnable(`id ${OUT}`), { limit: 200 });
    expect(out.hits[0]!.node.outgoingEdges).toEqual([{ id: 'out7093', name: 'next', target: { id: 't2n7093', loc: 'tasks:t2' } }]);
    expect(out.hits[1]!.node.outgoingEdges).toEqual([]);
    expect([byEnd('source_id'), byEnd('target_id')]).toEqual([1, 0]);

    const incoming = await ask(runnable(`id ${IN}`), { limit: 200 });
    expect(incoming.hits[0]!.node.incomingEdges).toEqual([{ id: 'in7093', name: 'see', source: { id: 'plain7093', loc: 'tasks:zz-plain' } }]);
    expect(incoming.hits[1]!.node.incomingEdges).toEqual([{ id: 'out7093', name: 'next', source: { id: 't1n7093', loc: 'tasks:t1' } }]);
    expect([byEnd('source_id'), byEnd('target_id')]).toEqual([0, 1]);
  }, SLOW_MS);

  it('finds an edge list behind an alias, an inline fragment and a named fragment, however deep', async () => {
    const expected = [{ id: 'out7093', name: 'next', target: { id: 't2n7093', loc: 'tasks:t2' } }];
    const aliased = await ask(runnable(`id links: ${OUT}`), { limit: 1 });
    expect(aliased.hits[0]!.node.links).toEqual(expected);
    const inline = await ask(runnable(`id ... on Node { ${OUT} }`), { limit: 1 });
    expect(inline.hits[0]!.node.outgoingEdges).toEqual(expected);
    const named = await ask(runnable('id ...Outer', `fragment Outer on Node { name ...Inner } fragment Inner on Node { ${OUT} }`), { limit: 1 });
    expect(named.hits[0]!.node.outgoingEdges).toEqual(expected);
    expect([byEnd('source_id'), byEnd('target_id')]).toEqual([1, 0]);
  }, SLOW_MS);

  it('every other field of a hit answers the same with and without the edge lists', async () => {
    // Every field of Node that takes no required argument, read from the schema itself, so a field added later is compared too.
    const introspection = await server.executeOperation({ query: `{ __type(name: "Node") { fields { name
      args { type { kind } defaultValue }
      type { kind ofType { kind ofType { kind ofType { kind } } } } } } }` }, { contextValue: context() });
    if (introspection.body.kind !== 'single') throw new Error('incremental response');
    type TypeRef = { kind: string; ofType?: TypeRef | null };
    const fields = (introspection.body.singleResult.data as { __type: { fields: Array<{ name: string; args: Array<{ type: TypeRef; defaultValue: string | null }>; type: TypeRef }> } }).__type.fields;
    const named = (t: TypeRef): string => (t.ofType ? named(t.ofType) : t.kind);
    const others = fields
      .filter((f) => f.name !== 'outgoingEdges' && f.name !== 'incomingEdges')
      .filter((f) => !f.args.some((a) => a.type.kind === 'NON_NULL' && a.defaultValue === null))
      .map((f) => (['SCALAR', 'ENUM'].includes(named(f.type)) ? f.name : `${f.name} { __typename }`));
    expect(others.length).toBeGreaterThan(40);
    const selection = others.join(' ');

    const without = await ask(runnable(selection), { limit: 200 });
    expect(onEdges().filter((sql) => /"edges"\."(source_id|target_id)" IN/.test(sql))).toEqual([]);
    const withEdges = await ask(runnable(`${selection} ${OUT} ${IN}`), { limit: 200 });
    // Not vacuous: the second answer does carry edges, and the first is a full node.
    expect(withEdges.hits[0]!.node.outgoingEdges).toHaveLength(1);
    expect(withEdges.hits[0]!.node.incomingEdges).toHaveLength(1);
    expect(without.hits[0]!.node).toMatchObject({ id: 't1n7093', loc: 'tasks:t1', isRunnable: true, content: 'How to feed the zebra, part 1.' });
    const stripped = withEdges.hits.map(({ node: { outgoingEdges: _out, incomingEdges: _in, ...rest } }) => ({ node: rest }));
    expect(without.hits).toEqual(stripped);
  }, SLOW_MS);

  it('a caller that passes no selection (an MCP tool reads the rows itself) still gets both lists', async () => {
    const result = await resolvers.Query.findNodes({}, { filter: { memoryRefs: [MEMORY], isRunnable: true }, limit: 1 }, context());
    const node = result.hits[0]!.node as unknown as { outgoingEdges: Array<{ id: string; target: { id: string } }>; incomingEdges: Array<{ id: string; source: { id: string } }> };
    expect(node.outgoingEdges.map((e) => [e.id, e.target.id])).toEqual([['out7093', 't2n7093']]);
    expect(node.incomingEdges.map((e) => [e.id, e.source.id])).toEqual([['in7093', 'plain7093']]);
  }, SLOW_MS);
});

describe('#7093 a findNodes page says whether more rows exist', () => {
  const locs = (page: Awaited<ReturnType<typeof ask>>) => page.hits.map((h) => h.node.loc as string);

  it('the plain list: true while rows remain past the page, false at the end, and the extra row is never served', async () => {
    const all = await ask(runnable('loc', '', 'hasMore'), { limit: 5 });
    expect([locs(all), all.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3', 'tasks:t4', 'tasks:t5'], false]);
    const four = await ask(runnable('loc', '', 'hasMore'), { limit: 4 });
    expect([locs(four), four.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3', 'tasks:t4'], true]);
    const middle = await ask(runnable('loc', '', 'hasMore'), { limit: 2, offset: 2 });
    expect([locs(middle), middle.hasMore]).toEqual([['tasks:t3', 'tasks:t4'], true]);
    const last = await ask(runnable('loc', '', 'hasMore'), { limit: 2, offset: 3 });
    expect([locs(last), last.hasMore]).toEqual([['tasks:t4', 'tasks:t5'], false]);
    const past = await ask(runnable('loc', '', 'hasMore'), { limit: 2, offset: 5 });
    expect([locs(past), past.hasMore]).toEqual([[], false]);
    // The page size rule is unchanged: no limit is 20 rows, and the cap is 200.
    const whole = await ask(runnable('loc', '', 'hasMore'), {});
    expect([whole.hits.length, whole.hasMore]).toEqual([5, false]);
  }, SLOW_MS);

  it('a list of direct children (the SQL form of the list)', async () => {
    const children = (limit: number) => ask(`{ findNodes(filter: { memoryRefs: ["${MEMORY}"], childrenOf: "tasks" }, sort: loc, limit: ${limit}) { hasMore reason hits { node { loc } } } }`);
    const five = await children(5);
    expect([locs(five), five.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3', 'tasks:t4', 'tasks:t5'], true]);
    const six = await children(6);
    expect([locs(six).at(-1), six.hits.length, six.hasMore]).toEqual(['tasks:zz-plain', 6, false]);
  }, SLOW_MS);

  it('a keyword search and a regex search, each asking one row past the page', async () => {
    const search = (mode: string, query: string, limit: number, extra = '') =>
      ask(`{ findNodes(query: "${query}", mode: ${mode}, sort: loc, filter: { memoryRefs: ["${MEMORY}"] }, limit: ${limit}${extra}) { hasMore reason hits { node { loc } } } }`);
    const two = await search('keyword', 'zebra', 2);
    expect([locs(two), two.hasMore]).toEqual([['tasks:t1', 'tasks:t2'], true]);
    const three = await search('keyword', 'zebra', 3);
    expect([locs(three), three.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3'], false]);
    const regexTwo = await search('regex', 'zeb.a', 2);
    expect([locs(regexTwo), regexTwo.hasMore]).toEqual([['tasks:t1', 'tasks:t2'], true]);
    const regexThree = await search('regex', 'zeb.a', 3);
    expect([locs(regexThree), regexThree.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3'], false]);
    // With a score floor the rows past the page are not judged against it: not known, so null, on a full and a short page.
    const floored = await search('keyword', 'zebra', 2, ', minScore: 0');
    expect([locs(floored), floored.hasMore]).toEqual([['tasks:t1', 'tasks:t2'], null]);
  }, SLOW_MS);

  it('a vector or hybrid search does not say (null), and an unreadable memory answers as a missing one', async () => {
    const ranked = (mode: string) => ask(`{ findNodes(query: "zebra", mode: ${mode}, filter: { memoryRefs: ["${MEMORY}"] }, limit: 2) { hasMore reason hits { node { loc } } } }`);
    expect((await ranked('vector')).hasMore).toBeNull();
    expect((await ranked('hybrid')).hasMore).toBeNull();
    // The reader's organization does not reach this memory once it belongs to another one.
    await db.organization.create({ data: { id: 'elsewhere7093', urn: 'elsewhere7093', name: 'Elsewhere' } });
    await db.memory.update({ where: { id: OTHER }, data: { organizationId: 'elsewhere7093' } });
    const named = (ref: string) => ask(`{ findNodes(filter: { memoryRefs: ["${ref}"], isRunnable: true }, limit: 1) { hasMore reason hits { node { loc } } } }`);
    const unreadable = await named(OTHER);
    expect(unreadable).toEqual({ hasMore: false, reason: null, hits: [] });
    expect(await named('70930000000000000000000000000009')).toEqual(unreadable);
  }, SLOW_MS);
});
