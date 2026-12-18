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
import { isEmbeddingConfigured } from '../../modules/core/lib/embedding/index.js';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';

const SLOW_MS = 120_000;
const ORG = 'org7093';
const USER = 'user7093';
const MEMORY = '70930000000000000000000000000001';
const OTHER = '70930000000000000000000000000002';
/** 201 runnable nodes, each a direct child of `many`, with a property and the word okapi: one more than the largest page. */
const MANY = '70930000000000000000000000000003';
/** A person who reads no memory at all. */
const NOBODY = 'nobody7093';

const logged = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let statements: string[] = [];
logged.$on('query', (event) => { statements.push(event.query); });
/**
 * Query events arrive after the answer: wait until none has come for 150 ms, however loaded the host is.
 * It returns early only if statement events arrive more than 150 ms apart, which would under-count; `ask` therefore waits
 * for its marker statement first, so a count of zero is a count of everything the operation sent.
 */
const settle = async () => {
  for (let seen = -1, quiet = 0; quiet < 3;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (statements.length === seen) quiet++; else { quiet = 0; seen = statements.length; }
  }
};
/** A statement sent after the operation has answered: its event is reported after every statement of the operation. */
const MARKER = 'SELECT 7093 AS "end_of_operation"';
const reported = async () => {
  await logged.$queryRawUnsafe(MARKER);
  for (let waited = 0; !statements.includes(MARKER); waited += 25) {
    if (waited > 30_000) throw new Error('the marker statement was never reported');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await settle();
  statements = statements.filter((sql) => sql !== MARKER);
};
const onEdges = () => statements.filter((sql) => /FROM "public"\."edges"/.test(sql));
const byEnd = (end: 'source_id' | 'target_id') => onEdges().filter((sql) => sql.includes(`"edges"."${end}" IN`)).length;

const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });
const context = (userId = USER) => ({ userId, roles: ['READER'], credentialStatus: 'authenticated', db: logged }) as unknown as Context;

async function ask(query: string, variables: Record<string, unknown> = {}, userId = USER) {
  await settle();
  statements = [];
  const response = await server.executeOperation({ query, variables }, { contextValue: context(userId) });
  if (response.body.kind !== 'single') throw new Error('incremental response');
  await reported();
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
  await db.user.create({ data: { id: NOBODY, handle: 'nobody7093', name: 'Nobody', email: 'nobody7093@test.invalid', roles: ['READER'] } });
  for (const [id, name] of [[MEMORY, 'tasks'], [OTHER, 'other'], [MANY, 'many']] as const) {
    await db.memory.create({ data: { id, organizationId: ORG, urn: `org7093:${name}`, name, class: 'knowledge', visibility: 'ORGANIZATION' } });
  }
  // Five runnable nodes t1 to t5, in loc order, three of them about a zebra; one plain node; one runnable node elsewhere.
  for (let i = 1; i <= 5; i++) {
    await db.node.create({ data: {
      id: `t${i}n7093`, memoryId: MEMORY, loc: `tasks:t${i}`, name: `Task ${i}`, isRunnable: true, role: 'task', properties: { stage: `s${i}` },
      content: i <= 3 ? `How to feed the zebra, part ${i}.` : `Something else, part ${i}.`,
    } });
  }
  await db.node.create({ data: { id: 'plain7093', memoryId: MEMORY, loc: 'tasks:zz-plain', name: 'Plain', content: 'Not runnable.' } });
  await db.node.create({ data: { id: 'far7093', memoryId: OTHER, loc: 'tasks:far', name: 'Far', isRunnable: true, role: 'task', content: 'In another memory.' } });
  // t1 -> t2, and plain -> t1: so t1 has one outgoing and one incoming edge.
  await db.edge.create({ data: { id: 'out7093', memoryId: MEMORY, loc: 'tasks:t1:next', sourceId: 't1n7093', targetId: 't2n7093', name: 'next' } });
  await db.edge.create({ data: { id: 'in7093', memoryId: MEMORY, loc: 'tasks:zz-plain:see', sourceId: 'plain7093', targetId: 't1n7093', name: 'see' } });
  await db.node.createMany({ data: Array.from({ length: 201 }, (_, i) => ({
    id: `m${String(i).padStart(3, '0')}n7093`, memoryId: MANY, loc: `many:n${String(i).padStart(3, '0')}`, name: `Many ${i}`, isRunnable: true, role: 'task',
    content: 'One of many okapi.', properties: { key: `n${String(i).padStart(3, '0')}` },
  })) });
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

  it('a list that a directive leaves out of the answer is still loaded: the look-ahead does not read directives', async () => {
    const page = await ask(runnable(`id outgoingEdges @include(if: false) { id }`), { limit: 1 });
    expect(page.hits).toEqual([{ node: { id: 't1n7093' } }]);
    expect([byEnd('source_id'), byEnd('target_id')]).toEqual([1, 0]);
  }, SLOW_MS);

  it('expand appends the same neighbours whether or not the selection names an edge list', async () => {
    const expanded = (selection: string) =>
      ask(`{ findNodes(query: "part 1", mode: keyword, sort: loc, expand: 1, filter: { memoryRefs: ["${MEMORY}"] }, limit: 1) { hits { score node { ${selection} } } } }`);
    const without = await expanded('id loc');
    // t1 is the hit; t2 (its outgoing edge) and the plain node (its incoming edge) are the neighbours expand appends.
    expect(without.hits.map((h) => h.node.loc).sort()).toEqual(['tasks:t1', 'tasks:t2', 'tasks:zz-plain']);
    const withEdges = await expanded(`id loc ${OUT} ${IN}`);
    expect(withEdges.hits.map(({ node: { id, loc } }) => ({ id, loc }))).toEqual(without.hits.map((h) => h.node));
    expect(withEdges.hits[0]!.node.outgoingEdges).toHaveLength(1);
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

  it('the plain list in each of its orders, and at the largest page', async () => {
    const sorted = (sort: string, limit: number) =>
      ask(`{ findNodes(filter: { memoryRefs: ["${MEMORY}"], isRunnable: true }, sort: ${sort}, limit: ${limit}) { hasMore reason hits { node { loc } } } }`);
    for (const sort of ['loc', 'seq', 'updatedAt']) {
      expect([sort, (await sorted(sort, 4)).hasMore, (await sorted(sort, 5)).hasMore]).toEqual([sort, true, false]);
    }
    // 201 rows match. The largest page is 200 rows, and a larger limit is that page: the row past it is asked for and counted.
    const many = (limit: number, offset = 0) =>
      ask(`{ findNodes(filter: { memoryRefs: ["${MANY}"], isRunnable: true }, limit: ${limit}, offset: ${offset}) { hasMore reason hits { node { loc } } } }`);
    const capped = await many(200);
    expect([capped.hits.length, locs(capped).at(-1), capped.hasMore]).toEqual([200, 'many:n199', true]);
    const over = await many(500);
    expect([over.hits.length, locs(over).at(-1), over.hasMore]).toEqual([200, 'many:n199', true]);
    const rest = await many(200, 1);
    expect([rest.hits.length, locs(rest).at(-1), rest.hasMore]).toEqual([200, 'many:n200', false]);
    const short = await many(199, 1);
    expect([short.hits.length, short.hasMore]).toEqual([199, true]);
  }, SLOW_MS);

  type Read = Awaited<ReturnType<typeof ask>> & { degraded: string | null };
  const read = async (args: string) => await ask(`{ findNodes(${args}) { hasMore reason degraded hits { node { loc } } } }`) as Read;
  const scope = `memoryRefs: ["${MEMORY}"]`;
  const TASKS = ['tasks:t1', 'tasks:t2', 'tasks:t3', 'tasks:t4', 'tasks:t5'];

  it('the filtered list (direct children, a where predicate, a property sort): true while rows remain, false at the end', async () => {
    // Direct children of tasks: t1 to t5 and the plain node, six rows.
    const children = (limit: number, offset = 0) => read(`filter: { ${scope}, childrenOf: "tasks" }, sort: loc, limit: ${limit}, offset: ${offset}`);
    const five = await children(5);
    expect([locs(five), five.hasMore]).toEqual([TASKS, true]);
    const six = await children(6);
    expect([locs(six), six.hasMore]).toEqual([[...TASKS, 'tasks:zz-plain'], false]);
    const middle = await children(2, 3);
    expect([locs(middle), middle.hasMore]).toEqual([['tasks:t4', 'tasks:t5'], true]);
    const last = await children(2, 4);
    expect([locs(last), last.hasMore]).toEqual([['tasks:t5', 'tasks:zz-plain'], false]);
    const past = await children(2, 6);
    expect([locs(past), past.hasMore]).toEqual([[], false]);
    // A where predicate: the five tasks carry a stage, the plain node does not.
    const where = (limit: number, offset = 0) => read(`filter: { ${scope}, where: { path: ["stage"], exists: true } }, limit: ${limit}, offset: ${offset}`);
    const whereFour = await where(4);
    expect([locs(whereFour), whereFour.hasMore]).toEqual([TASKS.slice(0, 4), true]);
    const whereFive = await where(5);
    expect([locs(whereFive), whereFive.hasMore]).toEqual([TASKS, false]);
    const whereMiddle = await where(2, 2);
    expect([locs(whereMiddle), whereMiddle.hasMore]).toEqual([['tasks:t3', 'tasks:t4'], true]);
    const whereLast = await where(2, 3);
    expect([locs(whereLast), whereLast.hasMore]).toEqual([['tasks:t4', 'tasks:t5'], false]);
    // A property sort over the five runnable nodes: stage s1 to s5 is the order t1 to t5.
    const byProperty = (limit: number, offset = 0) => read(`filter: { ${scope}, isRunnable: true }, sortProperty: { path: ["stage"] }, limit: ${limit}, offset: ${offset}`);
    const sortedFour = await byProperty(4);
    expect([locs(sortedFour), sortedFour.hasMore]).toEqual([TASKS.slice(0, 4), true]);
    const sortedFive = await byProperty(5);
    expect([locs(sortedFive), sortedFive.hasMore]).toEqual([TASKS, false]);
    const sortedLast = await byProperty(2, 3);
    expect([locs(sortedLast), sortedLast.hasMore]).toEqual([['tasks:t4', 'tasks:t5'], false]);
  }, SLOW_MS);

  it('a keyword search and a regex search without a score floor, in the relaxed, the literal and the identifier form too', async () => {
    const search = (mode: string, query: string, limit: number, extra = '') =>
      read(`query: "${query}", mode: ${mode}, sort: loc, filter: { ${scope} }, limit: ${limit}${extra}`);
    // Three nodes are about a zebra. A regex search is admitted ten times a minute per caller (#5486): this file sends six.
    for (const [mode, query] of [['keyword', 'zebra'], ['regex', 'zeb.a']] as const) {
      const two = await search(mode, query, 2);
      expect([mode, locs(two), two.hasMore]).toEqual([mode, ['tasks:t1', 'tasks:t2'], true]);
      const three = await search(mode, query, 3);
      expect([mode, locs(three), three.hasMore]).toEqual([mode, ['tasks:t1', 'tasks:t2', 'tasks:t3'], false]);
      const last = await search(mode, query, 1, ', offset: 2');
      expect([mode, locs(last), last.hasMore]).toEqual([mode, ['tasks:t3'], false]);
    }
    const middle = await search('keyword', 'zebra', 1, ', offset: 1');
    expect([locs(middle), middle.hasMore]).toEqual([['tasks:t2'], true]);
    const past = await search('keyword', 'zebra', 2, ', offset: 3');
    expect([locs(past), past.hasMore]).toEqual([[], false]);
    // In relevance order, the order of a search that names no sort.
    const ranked = (limit: number) => read(`query: "zebra", mode: keyword, filter: { ${scope} }, limit: ${limit}`);
    const rankedTwo = await ranked(2);
    expect([rankedTwo.hits.length, rankedTwo.hasMore]).toEqual([2, true]);
    const rankedThree = await ranked(3);
    expect([rankedThree.hits.length, rankedThree.hasMore]).toEqual([3, false]);
    // The relaxed form (no node holds both words, so the words are searched with OR), also on a later page.
    const relaxed = await search('keyword', 'zebra unicorn7093', 2);
    expect([locs(relaxed), relaxed.degraded, relaxed.hasMore]).toEqual([['tasks:t1', 'tasks:t2'], 'and_relaxed_to_or', true]);
    const relaxedAll = await search('keyword', 'zebra unicorn7093', 3);
    expect([locs(relaxedAll), relaxedAll.degraded, relaxedAll.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3'], 'and_relaxed_to_or', false]);
    const relaxedLast = await search('keyword', 'zebra unicorn7093', 1, ', offset: 2');
    expect([locs(relaxedLast), relaxedLast.degraded, relaxedLast.hasMore]).toEqual([['tasks:t3'], 'and_relaxed_to_or', false]);
    // The literal form of a query that does not parse.
    const literal = await search('keyword', '(zebra', 2);
    expect([locs(literal), literal.degraded, literal.hasMore]).toEqual([['tasks:t1', 'tasks:t2'], 'literal_fallback', true]);
    const literalAll = await search('keyword', '(zebra', 3);
    expect([locs(literalAll), literalAll.degraded, literalAll.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3'], 'literal_fallback', false]);
    // An identifier names one node.
    const identifier = await read(`query: "hrn:node:org7093:tasks:tasks:t1", mode: keyword, limit: 1`);
    expect([locs(identifier), identifier.hasMore]).toEqual([['tasks:t1'], false]);
  }, SLOW_MS);

  // Blind seat of #7166 (George, P2-2): the neighbours expand appends are context, so they neither fill the page nor count.
  it('the neighbours expand appends do not count: hasMore is the same with and without them, on a full page and on the last', async () => {
    const page = (limit: number, offset: number, expand: number) =>
      read(`query: "zebra", mode: keyword, sort: loc, filter: { ${scope} }, limit: ${limit}, offset: ${offset}, expand: ${expand}`);
    for (const [limit, offset, hasMore] of [[1, 0, true], [3, 0, false], [1, 2, false]] as const) {
      const plain = await page(limit, offset, 0);
      const expanded = await page(limit, offset, 1);
      expect([limit, offset, plain.hasMore, expanded.hasMore]).toEqual([limit, offset, hasMore, hasMore]);
      // The page's own rows come first and are the same; whatever follows them is what expand appended.
      expect(locs(expanded).slice(0, plain.hits.length)).toEqual(locs(plain));
    }
    // t1 has an outgoing edge to t2 and an incoming one from the plain node, so expanding the first page appends rows:
    // the answer holds more hits than the limit, and hasMore still says what the page alone says.
    const first = await page(1, 0, 1);
    expect([first.hits.length > 1, locs(first).includes('tasks:zz-plain'), first.hasMore]).toEqual([true, true, true]);
    // On the last page the appended plain node is not a row past the page either.
    const all = await page(3, 0, 1);
    expect([locs(all).slice(0, 3), locs(all).includes('tasks:zz-plain'), all.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3'], true, false]);
  }, SLOW_MS);

  it('each of those reads at the largest page: 201 rows match, and the row past the page is asked for and counted', async () => {
    const many = `memoryRefs: ["${MANY}"]`;
    const reads: Record<string, string> = {
      children: `filter: { ${many}, childrenOf: "many" }, sort: loc`,
      where: `filter: { ${many}, where: { path: ["key"], exists: true } }`,
      sortProperty: `filter: { ${many}, isRunnable: true }, sortProperty: { path: ["key"] }`,
      keyword: `query: "okapi", mode: keyword, sort: loc, filter: { ${many} }`,
      regex: `query: "okap.", mode: regex, sort: loc, filter: { ${many} }`,
    };
    for (const [name, args] of Object.entries(reads)) {
      // The largest page is 200 rows, and a larger limit is that page.
      const capped = await read(`${args}, limit: 200`);
      expect([name, capped.hits.length, locs(capped).at(-1), capped.hasMore]).toEqual([name, 200, 'many:n199', true]);
      const over = await read(`${args}, limit: 500`);
      expect([name, over.hits.length, locs(over).at(-1), over.hasMore]).toEqual([name, 200, 'many:n199', true]);
      const rest = await read(`${args}, limit: 200, offset: 1`);
      expect([name, rest.hits.length, locs(rest).at(-1), rest.hasMore]).toEqual([name, 200, 'many:n200', false]);
    }
  }, SLOW_MS);

  it('null where the search does not say: a score floor, vector, hybrid, and a vector search that cannot run', async () => {
    // With a score floor the rows past the page are not judged against it: on a full page and on a short one.
    const floored = await read(`query: "zebra", mode: keyword, sort: loc, filter: { ${scope} }, limit: 2, minScore: 0`);
    expect([locs(floored), floored.hasMore]).toEqual([['tasks:t1', 'tasks:t2'], null]);
    const flooredAll = await read(`query: "zebra", mode: keyword, sort: loc, filter: { ${scope} }, limit: 5, minScore: 0`);
    expect([locs(flooredAll), flooredAll.hasMore]).toEqual([['tasks:t1', 'tasks:t2', 'tasks:t3'], null]);
    // Vector and hybrid, on a memory with no vector index.
    expect((await read(`query: "zebra", mode: vector, filter: { ${scope} }, limit: 2`)).hasMore).toBeNull();
    const hybrid = await read(`query: "zebra", mode: hybrid, filter: { ${scope} }, limit: 2`);
    expect([hybrid.hits.length, hybrid.degraded, hybrid.hasMore]).toEqual([2, 'no_vector_index', null]);
    // On an indexed memory. The cases below hold only while no embedding service answers in this file: say so.
    expect(isEmbeddingConfigured()).toBe(false);
    const { vectorIndexEnabled } = await db.memory.findUniqueOrThrow({ where: { id: MANY }, select: { vectorIndexEnabled: true } });
    await db.memory.update({ where: { id: MANY }, data: { vectorIndexEnabled: true } });
    try {
      // A vector search that cannot run says why, and not false; hybrid answers with its keyword half.
      const unavailable = await read(`query: "okapi", mode: vector, filter: { memoryRefs: ["${MANY}"] }, limit: 2`);
      expect([unavailable.hits, unavailable.reason, unavailable.hasMore]).toEqual([[], 'embedding_unavailable', null]);
      const keywordHalf = await read(`query: "okapi", mode: hybrid, filter: { memoryRefs: ["${MANY}"] }, limit: 2`);
      expect([keywordHalf.hits.length, keywordHalf.degraded, keywordHalf.hasMore]).toEqual([2, 'embedding_unavailable', null]);
    } finally {
      await db.memory.update({ where: { id: MANY }, data: { vectorIndexEnabled } });
    }
  }, SLOW_MS);

  it('a search with no memory to read answers false, the same for an unreadable memory as for a missing one', async () => {
    const empty = { hasMore: false, reason: null, hits: [] };
    // A person who reads no memory, with and without a query, and through the scope argument.
    for (const args of ['limit: 2', 'query: "zebra", mode: keyword, limit: 2', 'query: "zebra", mode: hybrid, limit: 2', 'scope: "global", limit: 2']) {
      expect([args, await ask(`{ findNodes(${args}) { hasMore reason hits { node { loc } } } }`, {}, NOBODY)]).toEqual([args, empty]);
    }
    // The reader's organization does not reach this memory once it belongs to another one.
    const named = (ref: string, extra = '') => ask(`{ findNodes(filter: { memoryRefs: ["${ref}"], isRunnable: true }, limit: 1${extra}) { hasMore reason hits { node { loc } } } }`);
    expect((await named(OTHER)).hits).toHaveLength(1);
    await db.organization.create({ data: { id: 'elsewhere7093', urn: 'elsewhere7093', name: 'Elsewhere' } });
    await db.memory.update({ where: { id: OTHER }, data: { organizationId: 'elsewhere7093' } });
    try {
      for (const extra of ['', ', query: "memory", mode: keyword']) {
        const unreadable = await named(OTHER, extra);
        expect([extra, unreadable]).toEqual([extra, empty]);
        expect([extra, await named('70930000000000000000000000000009', extra)]).toEqual([extra, unreadable]);
      }
    } finally {
      await db.memory.update({ where: { id: OTHER }, data: { organizationId: ORG } });
    }
  }, SLOW_MS);
});
