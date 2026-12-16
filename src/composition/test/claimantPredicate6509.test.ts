/**
 * #6509 (cor:api:040:03, cor:urn:030:02 ruling 0221; cor:acl:010:01; cor:acl:140:02 Proposed for the branch arm): ONE claimant
 * predicate on every door. An address held by several live claimants refuses as ambiguous when the caller can read at least one
 * of them, and "reads a claimant" is whatever the single read admits for that claimant and that caller, never a per-door choice.
 *
 * The four sites, for the same pure App key and the same refs:
 *   MCP `hadron_get_nodes` (memory group and moved-node fallback), GraphQL `nodeBatch(refs:)`, GraphQL `node(ref:)`,
 *   MCP `hadron_get_node` (the reference door, already settled by #5891).
 * Claimants are [foreign, X]: the foreign one the key cannot read, X varies:
 *   memory claimants (two live memories hold the legacy address): whole read, branch-only grant, PUBLIC knowledge, unreadable;
 *   node claimants (a moved-node alias names two nodes): whole read, a branch grant containing the node, a branch elsewhere in the
 *   memory, PUBLIC knowledge, unreadable.
 * Counts as read => the whole call is refused as ambiguous. Does not count => the entry is unavailable, byte-identical to a
 * never-existing address.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, node } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 60_000 });

const AMBIGUOUS = /AMBIGUOUS_LEGACY_URN|AmbiguousLegacyUrn/;
const server = new ApolloServer<Context>({ typeDefs, resolvers });
const keyCtx = (): Context => ({ db, ...keyAuth() } as unknown as Context);
const mcp = () => createTestableMcpServer(keyAuth());

type Outcome = 'refused' | 'unavailable';
type Door = 'mcpBatch' | 'gqlBatch' | 'gqlNode' | 'mcpNode';
const DOORS: Door[] = ['mcpBatch', 'gqlBatch', 'gqlNode', 'mcpNode'];

async function gql(query: string, variables: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: keyCtx() });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: Array<{ message: string }> };
}

/** What a door answers for `ref` (with `readable` alongside in the batch forms): the raw text, for byte comparison. */
async function ask(door: Door, ref: string, readable: string): Promise<string> {
  try {
    if (door === 'mcpBatch') return JSON.stringify(await mcp().callToolText('hadron_get_nodes', { refs: [ref, readable] }));
    if (door === 'mcpNode') return JSON.stringify(await mcp().callToolText('hadron_get_node', { urn: ref }));
    if (door === 'gqlBatch') {
      return JSON.stringify(await gql('query($refs: [ID!]) { nodeBatch(refs: $refs) { nodes { id } unavailable } }', { refs: [ref, readable] }));
    }
    return JSON.stringify(await gql('query($ref: ID!) { node(ref: $ref) { id loc } }', { ref }));
  } catch (e) {
    return `thrown ${(e as Error).name}: ${(e as Error).message}`;
  }
}
const outcomeOf = (text: string): Outcome => (AMBIGUOUS.test(text) ? 'refused' : 'unavailable');

interface Scenario { addr: string; expected: Outcome; names: string[] }
const scenarios = new Map<string, Scenario>();
let readableUrn: string;
let readableId: string;
const MISSING = 'nothing6509:gone:docs';

const mem = async (legacyUrn: string | null, visibility?: 'PUBLIC') => {
  const m = await alicesMemory();
  if (legacyUrn) await db.memory.update({ where: { id: m.id }, data: { legacyUrn } });
  if (visibility) await db.memory.update({ where: { id: m.id }, data: { visibility } });
  return m as unknown as { id: string; urn: string };
};

beforeEach(async () => {
  await seedBranchRig('cl6509');
  scenarios.clear();
  const own = await mem(null);
  await node(own.id, 'docs', 'readable6509');
  await activeGrant({ memory: own.id });
  readableId = (await db.node.findFirstOrThrow({ where: { memoryId: own.id, loc: 'docs' }, select: { id: true } })).id;
  readableUrn = `hrn:node:${own.urn}:docs`;

  // Memory claimants: the legacy address is held by [foreign, X]; both hold a node at `docs`.
  const memoryCase = async (key: string, expected: Outcome, setup: (x: { id: string }) => Promise<void>, pub = false) => {
    const addr = `mem6509:${key}`;
    const foreign = await mem(addr);
    const x = await mem(addr, pub ? 'PUBLIC' : undefined);
    for (const m of [foreign, x]) await node(m.id, 'docs', 'marker6509');
    await db.node.create({ data: { id: generateId(), memoryId: x.id, loc: 'other', name: 'other', content: 'm' } as never });
    await setup(x);
    scenarios.set(`memory ${key}`, { addr: `hrn:node:${addr}:docs`, expected, names: [foreign.id, foreign.urn, x.id, x.urn] });
  };
  await memoryCase('whole', 'refused', (x) => activeGrant({ memory: x.id }).then(() => undefined));
  await memoryCase('branch-only', 'refused', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined));
  await memoryCase('public', 'refused', async () => undefined, true);
  await memoryCase('unreadable', 'unavailable', async () => undefined);

  // Node claimants: a moved-node alias `<addr>:docs` names [foreign node, X node].
  const nodeCase = async (key: string, expected: Outcome, setup: (x: { id: string }) => Promise<void>, pub = false) => {
    const addr = `nod6509:${key}`;
    const foreign = await mem(null);
    const x = await mem(null, pub ? 'PUBLIC' : undefined);
    const fnode = await node(foreign.id, 'docs', 'marker6509');
    const xnode = await node(x.id, 'docs', 'marker6509');
    await node(x.id, 'other', 'marker6509');
    await setup(x);
    await db.urnAlias.createMany({
      data: [fnode, xnode].map((n, i) => ({
        id: `a6509-${key}-${i}`, urn: `${addr}:docs`, entityType: 'NODE' as const, entityId: n.id, reason: 'RENAME' as const,
      })),
    });
    scenarios.set(`node ${key}`, { addr: `hrn:node:${addr}:docs`, expected, names: [foreign.id, foreign.urn, x.id, x.urn, fnode.id, xnode.id] });
  };
  await nodeCase('whole', 'refused', (x) => activeGrant({ memory: x.id }).then(() => undefined));
  await nodeCase('branch-contains-node', 'refused', (x) => activeGrant({ memory: x.id, branch: 'docs' }).then(() => undefined));
  await nodeCase('branch-elsewhere', 'unavailable', (x) => activeGrant({ memory: x.id, branch: 'other' }).then(() => undefined));
  await nodeCase('public', 'refused', async () => undefined, true);
  await nodeCase('unreadable', 'unavailable', async () => undefined);
});

describe('#6509: one claimant predicate on every door', () => {
  for (const door of DOORS) {
    it(`${door}: refuses when a claimant counts as read, conceals when none does`, async () => {
      const got: Record<string, Outcome> = {};
      const want: Record<string, Outcome> = {};
      for (const [name, s] of scenarios) {
        got[name] = outcomeOf(await ask(door, s.addr, readableUrn));
        want[name] = s.expected;
      }
      expect(got).toEqual(want);
    });

    it(`${door}: a refusal names no claimant, and a concealed address is byte-identical to a never-existing one`, async () => {
      const missing = await ask(door, `hrn:node:${MISSING}`, readableUrn);
      for (const [name, s] of scenarios) {
        const text = await ask(door, s.addr, readableUrn);
        for (const n of s.names) expect(text, name).not.toContain(n);
        if (s.expected === 'unavailable') {
          expect(text.replaceAll(s.addr, 'REF'), name).toBe(missing.replaceAll(`hrn:node:${MISSING}`, 'REF'));
        }
      }
    });
  }

  it('the doors agree: the same caller and refs answer the same on all four', async () => {
    for (const [name, s] of scenarios) {
      const outcomes = await Promise.all(DOORS.map(async (d) => outcomeOf(await ask(d, s.addr, readableUrn))));
      expect({ name, outcomes }, name).toEqual({ name, outcomes: DOORS.map(() => s.expected) });
    }
  });

  it('a refusal returns nothing of the rest of the batch', async () => {
    for (const door of ['mcpBatch', 'gqlBatch'] as const) {
      for (const [name, s] of scenarios) {
        if (s.expected !== 'refused') continue;
        expect(await ask(door, s.addr, readableUrn), `${door} ${name}`).not.toContain(readableId);
      }
    }
  });
});
