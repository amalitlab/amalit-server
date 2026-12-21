/**
 * amalit-server#6483 item 4 (#6470 SEC10 P3-1; cor:acl:140:02, the branch clause) — a pure App key on a memory it reads only
 * through a `branch` grant gets nothing from `Node.edgeSetSeq` that it would not get for an unreadable memory.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { activeGrant, alicesMemory, keyAuth, seedBranchRig } from '../../../lib/grants/branchReadFixtures5982.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });

beforeEach(() => seedBranchRig('br6483'));

async function read(ref: string) {
  const result = await server.executeOperation(
    { query: 'query($ref: ID!) { node(ref: $ref) { loc edgeSetSeq outgoingEdges { id } } }', variables: { ref } },
    { contextValue: { db, ...keyAuth() } as unknown as Context },
  );
  return (result.body as { singleResult: { data?: any; errors?: unknown } }).singleResult;
}

/** A node at `docs:api` with one outgoing edge, so its marker is 1. */
async function markedNode() {
  const m = await alicesMemory();
  const [from, to] = await Promise.all(['docs:api', 'docs:target'].map((loc) =>
    db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc } as never })));
  await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: from!.id, targetId: to!.id, loc: 'e' } as never });
  expect(await db.nodeEdgeMark.findUnique({ where: { nodeId: from!.id } })).toMatchObject({ seq: 1 });
  return { memory: m, id: from!.id };
}

describe('#6483 item 4: the edge-set marker on a branch-only read', () => {
  it('a pure App key with a branch grant reads the node and gets no marker', async () => {
    const { memory, id } = await markedNode();
    await activeGrant({ memory: memory.id, branch: 'docs' });
    const got = await read(id);
    expect(got.errors).toBeUndefined();
    expect(got.data.node).toEqual({ loc: 'docs:api', edgeSetSeq: null, outgoingEdges: [] });
  });

  it('with no grant the node is absent altogether', async () => {
    const { id } = await markedNode();
    expect((await read(id)).data.node).toBeNull();
  });

  it('control: with a whole-memory grant the same key reads the marker', async () => {
    const { memory, id } = await markedNode();
    await activeGrant({ memory: memory.id });
    expect((await read(id)).data.node).toMatchObject({ edgeSetSeq: 1 });
  });
});
