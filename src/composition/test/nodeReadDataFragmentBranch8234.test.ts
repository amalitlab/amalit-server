/**
 * #8234 (follow-up to #6641; cor:api:040:01, cor:api:040:03): a `#data` address read by a caller who reaches the memory ONLY
 * through a `memory.read` grant carrying a `branch` (#5412). The address reads its node exactly as the plain address does:
 *
 *   1. a node inside the branch is returned through `<node>#data`, on `node(ref:)` and `nodeBatch(refs:)`;
 *   2. a node outside the branch answers through `<node>#data` exactly as a missing node does, on both reads.
 *
 * The branch rig is the one `nodeBatchBranch7037.test.ts` uses: an App key holding a branch grant on Alice's memory.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, node } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';
vi.setConfig({ testTimeout: 60_000 });

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const keyCtx = (): Context => ({ db, ...keyAuth() } as unknown as Context);
type Body = { data?: Record<string, any> | null; errors?: Array<{ message: string; extensions?: Record<string, unknown> }> };
async function gql(query: string, variables: Record<string, unknown>): Promise<Body> {
  const res = await server.executeOperation({ query, variables }, { contextValue: keyCtx() });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as Body;
}

const ONE = `query($ref: ID!) { node(ref: $ref) { id loc } }`;
const REFS = `query($refs: [ID!]) { nodeBatch(refs: $refs) { nodes { id loc } unavailable truncated omitted } }`;
const one = (ref: string) => gql(ONE, { ref });
const refs = (r: string[]) => gql(REFS, { refs: r });

/** A memory with a node inside the `docs` branch and one outside it; the App key holds a branch grant on `docs`. */
async function branchWorld() {
  const m = await alicesMemory();
  const inside = await node(m.id, 'docs:api');
  const outside = await node(m.id, 'other');
  await activeGrant({ memory: m.id, branch: 'docs' });
  return { urn: (loc: string) => emitNodeUrnV2(m.urn, loc), inside, outside };
}

beforeEach(() => seedBranchRig('df8234'));

describe('#8234: a branch-only caller reads a #data address as the plain address', () => {
  it('a node inside the branch is returned through <node>#data, on node(ref:) and nodeBatch', async () => {
    const { urn, inside } = await branchWorld();
    const ref = `${urn('docs:api')}#data`;
    const single = await one(ref);
    expect(single.errors).toBeUndefined();
    expect(single.data!.node?.id).toBe(inside.id);
    const b = await refs([ref]);
    expect(b.errors).toBeUndefined();
    expect(b.data!.nodeBatch.nodes.map((n: { id: string }) => n.id)).toEqual([inside.id]);
    expect(b.data!.nodeBatch.unavailable).toEqual([]);
  });

  it('a node outside the branch answers through <node>#data exactly as a missing node does, on both reads', async () => {
    const { urn } = await branchWorld();
    const denied = `${urn('other')}#data`;
    const missing = `${urn('nothing8234')}#data`;
    expect(await one(denied)).toEqual(await one(missing));
    expect((await one(denied)).data!.node).toBeNull();
    const d = await refs([denied]);
    const n = await refs([missing]);
    expect(d.data!.nodeBatch.nodes).toEqual([]);
    expect(d.data!.nodeBatch.unavailable).toEqual([denied]);
    expect(JSON.stringify(d).replaceAll(denied, 'REF')).toBe(JSON.stringify(n).replaceAll(missing, 'REF'));
  });
});
