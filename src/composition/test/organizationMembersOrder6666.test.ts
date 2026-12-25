/**
 * #6666 — an organization's members, and the agent memory items the #6293 test compares, have a total order: the
 * product order (`createdAt`) first, then `id`. Rows with the same `createdAt` came back in whatever order the planner
 * chose, so the #6293 comparison failed now and then with two rows swapped.
 *
 * Each pin inserts the rows in the order OPPOSITE to their ids, so a heap scan (insertion order) answers the wrong way
 * round unless the query orders by the id too.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const AT = new Date('2026-02-01T00:00:00.000Z');
const server = new ApolloServer<Context>({ typeDefs, resolvers });

async function ask(query: string, variables: Record<string, unknown>) {
  const response = await server.executeOperation({ query, variables }, { contextValue: { workerCredential: null, db, userId: 'u6666-a', roles: [] } });
  if (response.body.kind !== 'single') throw new Error('incremental response');
  expect(response.body.singleResult.errors).toBeUndefined();
  return response.body.singleResult.data as Record<string, any>;
}

beforeAll(async () => {
  await cleanDb(db);
  for (const id of ['u6666-a', 'u6666-b', 'u6666-c']) await db.user.create({ data: { id, handle: `h-${id}`, createdAt: AT, updatedAt: AT } });
  await db.organization.create({ data: { id: 'o6666', name: 'Org 6666', urn: 'org6666.example', createdAt: AT, updatedAt: AT } });
  // Ids descending, insertion order descending, every createdAt equal.
  for (const [id, userId] of [['m6666-c', 'u6666-c'], ['m6666-b', 'u6666-b'], ['m6666-a', 'u6666-a']] as const) {
    await db.orgMember.create({ data: { id, organizationId: 'o6666', userId, role: id === 'm6666-a' ? 'OWNER' : 'READER', createdAt: AT } });
  }
  await db.memory.create({ data: { id: 'y6666-0', organizationId: 'o6666', name: 'm0', urn: 'org6666.example:m0', class: 'knowledge', visibility: 'PUBLIC', createdAt: AT, updatedAt: AT } });
  await db.memory.create({ data: { id: 'y6666-1', organizationId: 'o6666', name: 'm1', urn: 'org6666.example:m1', class: 'knowledge', visibility: 'PUBLIC', createdAt: AT, updatedAt: AT } });
  await db.memory.create({ data: { id: 'y6666-2', organizationId: 'o6666', name: 'm2', urn: 'org6666.example:m2', class: 'knowledge', visibility: 'PUBLIC', createdAt: AT, updatedAt: AT } });
  await db.agent.create({ data: { id: 'a6666000000070008000000000000001', organizationId: 'o6666', name: 'agent', urn: 'org6666.example:a', visibility: 'PUBLIC', createdBy: 'u6666-a', createdAt: AT, updatedAt: AT } });
  // Inserted a, b, c; createdAt runs the other way, so the product order (createdAt) is c, b, a. Two items share the
  // earliest createdAt and are ordered by id.
  for (const [id, memoryId, minutes] of [['i6666-a', 'y6666-0', 2], ['i6666-b', 'y6666-1', 0], ['i6666-c', 'y6666-2', 0]] as const) {
    await db.agentMemoryItem.create({ data: { id, agentId: 'a6666000000070008000000000000001', memoryId, role: 'read', createdAt: new Date(AT.getTime() + minutes * 60_000) } });
  }
});
afterAll(async () => { await server.stop(); });

describe('#6666 total order of rows that share a createdAt', () => {
  it('Organization.members (the #6293 flake): createdAt, then id, on the real read', async () => {
    const data = await ask('query { organizations(limit: 10, offset: 0) { items { id members { id } } } }', {});
    expect(data.organizations.items.find((o: { id: string }) => o.id === 'o6666').members.map((m: { id: string }) => m.id)).toEqual(['m6666-a', 'm6666-b', 'm6666-c']);
  });

  it('Agent.memoryItems: createdAt, then id, on the real read', async () => {
    const data = await ask('query($ref: ID!) { agent(ref: $ref) { memoryItems { id } } }', { ref: 'a6666000000070008000000000000001' });
    expect(data.agent.memoryItems.map((m: { id: string }) => m.id)).toEqual(['i6666-b', 'i6666-c', 'i6666-a']);
  });
});
