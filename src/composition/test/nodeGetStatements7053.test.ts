/**
 * #7053 — how many SQL statements one `hadron node get` runs: its five GraphQL requests, each through the real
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
import { NODE_GET, NODE_ID, RAW_KEY, addEdges, seedNodeGet } from './nodeGetStatements7053.fixture.js';

/** The bound for the whole read (hadron-server#7053). */
const MAX_STATEMENTS = 210;
/** Outside authentication and transactions: what reading a row once per query can reach. */
const MAX_OUTSIDE_TRANSACTIONS = 80;
const SLOW_MS = 120_000;

const pooled = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
const inTransactions = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let outside = 0;
let inside = 0;
pooled.$on('query', () => { outside++; });
inTransactions.$on('query', () => { inside++; });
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
  const requests = [];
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
});
