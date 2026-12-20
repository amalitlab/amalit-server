/**
 * #7053 — how many SQL statements one `amalit node get` runs: its five GraphQL requests, each through the real
 * credential path, on two clients so the statements inside interactive transactions are counted apart from the rest.
 * Authentication and the transactions' own re-checks have to stay; what may shrink is everything outside them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import type { Request } from 'express';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolveCredentialContextWithStatus } from '../../modules/auth/middleware/auth.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';
import { NODE_GET, NODE_ID, RAW_KEY, addAppOnlyNode, addComments, addDeepNode, addEdges, appOnly, seedNodeGet } from './nodeGetStatements7053.fixture.js';

/** The bound for the whole read (hadron-server#7053). */
const MAX_STATEMENTS = 210;
/** Outside authentication and transactions: what reading a row once per query can reach. */
const MAX_OUTSIDE_TRANSACTIONS = 80;
/** The same read of a memory only the App fold reaches (706 before #7053): most of it is the transactions' own re-check. */
const MAX_APP_ONLY_STATEMENTS = 660;
const SLOW_MS = 120_000;

const pooled = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
const inTransactions = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let outside = 0;
let inside = 0;
// Prisma checks an idle connection with `SELECT 1` when it happens to take one: not a read of ours, and not repeatable.
const isPing = (event: { query: string }) => event.query === 'SELECT 1';
pooled.$on('query', (event) => { if (!isPing(event)) outside++; });
inTransactions.$on('query', (event) => { if (!isPing(event)) inside++; });
const split = new Proxy(pooled, {
  get: (target, key) => {
    const owner = key === '$transaction' ? inTransactions : target;
    const value = Reflect.get(owner, key);
    return typeof value === 'function' ? value.bind(owner) : value;
  },
}) as unknown as typeof db;

const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });
/** Query events and the usage recorder's write arrive after the answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

async function ask(query: string, variables: Record<string, unknown>) {
  outside = 0;
  inside = 0;
  const { auth } = await resolveCredentialContextWithStatus({ headers: { authorization: `Bearer ${RAW_KEY}` } } as Request, split);
  await settle();
  const authentication = outside;
  const response = await server.executeOperation({ query, variables }, { contextValue: { ...auth, db: split } as Context });
  if (response.body.kind !== 'single') throw new Error('incremental response');
  await settle();
  expect(response.body.singleResult.errors).toBeUndefined();
  return { data: response.body.singleResult.data as Record<string, any>, authentication, outside: outside - authentication, inside };
}

/** One whole node read. Each request is asked twice and the second one counted, so no first-use read is in the count. */
async function nodeGet() {
  const requests: Array<Awaited<ReturnType<typeof ask>> & { name: string }> = [];
  for (const { name, query, variables } of NODE_GET) {
    await ask(query, variables);
    requests.push({ name, ...(await ask(query, variables)) });
  }
  const sum = (key: 'authentication' | 'outside' | 'inside') => requests.reduce((n, r) => n + r[key], 0);
  return { requests, authentication: sum('authentication'), outside: sum('outside'), inside: sum('inside') };
}

afterAll(async () => {
  await server.stop();
  await pooled.$disconnect();
  await inTransactions.$disconnect();
});

describe('#7053 statements of one node get', () => {
  beforeAll(async () => { await cleanDb(db); await seedNodeGet(db); }, SLOW_MS);

  it('stays within the bound, and every request answers the node', async () => {
    const read = await nodeGet();
    const [resolved, byUrn, node, byId, comments] = read.requests.map((r) => r.data);
    expect(resolved!.resolveUrn.id).toBe(NODE_ID);
    expect(node!.node).toMatchObject({ id: NODE_ID, content: 'A small node.', memory: { urn: 'hrn:mem:org7053:notes' } });
    for (const batch of [byUrn, byId, comments]) expect(batch!.nodeBatch.nodes.map((n: { id: string }) => n.id)).toEqual([NODE_ID]);
    expect(read.outside).toBeLessThanOrEqual(MAX_OUTSIDE_TRANSACTIONS);
    expect(read.authentication + read.outside + read.inside).toBeLessThanOrEqual(MAX_STATEMENTS);
  }, SLOW_MS);

  it('edges to nodes of the same memory cost nothing more', async () => {
    const get = NODE_GET.find((r) => r.name === 'GetNode')!;
    await addEdges(db, 1);
    await ask(get.query, get.variables);
    const one = await ask(get.query, get.variables);
    await addEdges(db, 12);
    const twelve = await ask(get.query, get.variables);
    expect(one.data.node.outgoingEdges).toHaveLength(1);
    expect(twelve.data.node.outgoingEdges).toHaveLength(12);
    expect(twelve.outside + twelve.inside).toBe(one.outside + one.inside);
  }, SLOW_MS);

  it('more comments, and nodes above it, cost nothing more', async () => {
    await addComments(db, 1); // the first comment adds the one load of incoming edges' sources
    const before = await nodeGet();
    await addComments(db, 6);
    const { requests, ...after } = await nodeGet();
    expect(requests.at(-1)!.data.nodeBatch.nodes[0].commentSummary).toMatchObject({ openThreads: 6, comments: 6 });
    expect(after).toEqual({ authentication: before.authentication, outside: before.outside, inside: before.inside });

    const deep = await addDeepNode(db, 8);
    const flat = NODE_GET.find((r) => r.name === 'CommentSummaries')!;
    const total = async (ref: string) => {
      await ask(flat.query, { refs: [ref] });
      const r = await ask(flat.query, { refs: [ref] });
      const g = await ask(NODE_GET.find((q) => q.name === 'GetNode')!.query, { ref });
      expect(g.data.node.id).toBe(ref);
      return r.outside + r.inside + g.outside + g.inside;
    };
    expect(await total(deep.deepest)).toBe(await total(deep.top));
  }, SLOW_MS);

  it('a memory reached only through the App stays within its own bound', async () => {
    const requests = NODE_GET.map((r) => ({ ...r, variables: appOnly(r.variables) }));
    await addAppOnlyNode(db);
    expect((await ask(requests[2]!.query, requests[2]!.variables)).data.node.content).toBe('A small node.');
    let total = 0;
    for (const { query, variables } of requests) {
      await ask(query, variables);
      const r = await ask(query, variables);
      total += r.authentication + r.outside + r.inside;
    }
    expect(total).toBeLessThanOrEqual(MAX_APP_ONLY_STATEMENTS);
  }, SLOW_MS);
});
