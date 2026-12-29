/**
 * #9342 (PR 1 of 2; cor:acl:140:02, the branch clause) — a pure App key on a memory it reads only through a `branch` grant gets
 * an empty page with total 0 from `Node.outgoingEdgesPage` / `incomingEdgesPage`, though the node has live edges both ways.
 * A control with a whole-memory grant reads them, so the empty answer is the guard and not an absence of edges.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { activeGrant, alicesMemory, keyAuth, seedBranchRig } from '../../../test/branchReadFixtures5982.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });

beforeEach(() => seedBranchRig('br9342'));

async function read(ref: string) {
  const result = await server.executeOperation(
    { query: 'query($ref: ID!) { node(ref: $ref) { loc outgoingEdgesPage { items { id } total hasMore } incomingEdgesPage { items { id } total hasMore } } }', variables: { ref } },
    { contextValue: { db, ...keyAuth() } as unknown as Context },
  );
  return (result.body as { singleResult: { data?: any; errors?: unknown } }).singleResult;
}

/** A node at `docs:api` with one live edge out and one in. */
async function linkedNode() {
  const m = await alicesMemory();
  const [mid, far] = await Promise.all(['docs:api', 'docs:far'].map((loc) =>
    db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc } as never })));
  await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: mid!.id, targetId: far!.id, loc: 'out' } as never });
  await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: far!.id, targetId: mid!.id, loc: 'in' } as never });
  return { memory: m, id: mid!.id };
}

describe('#9342: the edge pages on a branch-only read', () => {
  it('a pure App key with a branch grant reads the node and gets empty pages with total 0', async () => {
    const { memory, id } = await linkedNode();
    await activeGrant({ memory: memory.id, branch: 'docs' });
    const got = await read(id);
    expect(got.errors).toBeUndefined();
    expect(got.data.node).toEqual({
      loc: 'docs:api',
      outgoingEdgesPage: { items: [], total: 0, hasMore: false },
      incomingEdgesPage: { items: [], total: 0, hasMore: false },
    });
  });

  it('control: with a whole-memory grant the same key pages both edges', async () => {
    const { memory, id } = await linkedNode();
    await activeGrant({ memory: memory.id });
    const got = await read(id);
    expect(got.errors).toBeUndefined();
    expect(got.data.node.outgoingEdgesPage).toMatchObject({ total: 1, hasMore: false });
    expect(got.data.node.incomingEdgesPage).toMatchObject({ total: 1, hasMore: false });
  });
});
