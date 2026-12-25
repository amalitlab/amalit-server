/**
 * hadron-server#6483 — the follow-ups of the #6049 edge-set marker (`Node.edgeSetSeq`): the order of the two COMMIT-time
 * folds, the lock order of the marker fold itself, a marker that survives a hard delete and re-create of its node, the pins
 * #6470's seats asked for on the target triggers, and the one shared, batched re-read of a node's edges.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import type { Prisma } from '../../../../../generated/prisma/index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Tx = Prisma.TransactionClient;

let userId: string, orgId: string, memoryId: string, siblingMemoryId: string;
let source: string, other: string, a: string, b: string;

const node = async (loc: string, memory = memoryId, id = generateId()) =>
  (await db.node.create({ data: { id, memoryId: memory, loc, name: loc } as never })).id;
const edge = (tx: Tx | typeof db, sourceId: string, targetId: string, memory = memoryId) =>
  tx.edge.create({ data: { id: generateId(), memoryId: memory, sourceId, targetId, loc: generateId() } });
const mark = async (nodeId: string) => (await db.nodeEdgeMark.findUnique({ where: { nodeId } }))?.seq ?? 0;

/** A barrier: `open()` resolves `opened`. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { open, opened };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Marks', urn: 'marks6483.example' } });
  orgId = org.id;
  userId = (await db.user.create({ data: { handle: 'marks6483-admin', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({ data: { name: 'Marks', urn: 'marks6483.example:marks', class: 'knowledge', organizationId: orgId } })).id;
  siblingMemoryId = (await db.memory.create({ data: { name: 'Sibling', urn: 'marks6483.example:sibling', class: 'knowledge', organizationId: orgId } })).id;
  source = await node('source');
  other = await node('other');
  a = await node('a');
  b = await node('b');
});

describe('item 1: the memory total is always locked before an edge marker', () => {
  it('a commit that fires the marker fold first holds no marker while it waits for the total', async () => {
    await edge(db, source, a);
    const holding = gate();
    const release = gate();
    let holderPid = 0;
    const holder = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      holderPid = pid;
      await tx.$queryRaw`SELECT 1 FROM memory_node_totals WHERE memory_id = ${memoryId} FOR UPDATE`;
      holding.open();
      await release.opened;
    }, { timeout: 30_000 });
    await holding.opened;
    // The edge is written first, so the marker fold's event is queued before the total's.
    const writer = db.$transaction(async (tx) => {
      await edge(tx, source, b);
      await tx.node.create({ data: { id: generateId(), memoryId, loc: 'late', name: 'late' } as never });
    }, { timeout: 30_000 });
    try {
      await waitForLockWaitersBlockedBy(db, holderPid);
      await expect(db.$queryRaw`SELECT 1 FROM node_edge_marks WHERE node_id = ${source} FOR UPDATE NOWAIT`).resolves.toHaveLength(1);
    } finally {
      release.open();
      await Promise.all([holder, writer]);
    }
    expect(await mark(source)).toBe(2);
  });

  it('two transactions that fire the two folds in opposite order both commit', async () => {
    await edge(db, source, a);
    const totalHeld = gate();
    const totalFirst = db.$transaction(async (tx) => {
      await tx.node.create({ data: { id: generateId(), memoryId, loc: 'n1', name: 'n1' } as never });
      await edge(tx, source, b);
      await tx.$executeRaw`SET CONSTRAINTS memory_node_pending_fold IMMEDIATE`;
      const [{ pid: ownPid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      totalHeld.open();
      // Until the other transaction is blocked (or has made this one's next step impossible).
      await waitForLockWaitersBlockedBy(db, ownPid);
      await tx.$executeRaw`SET CONSTRAINTS node_edge_mark_pending_fold IMMEDIATE`;
    }, { timeout: 30_000 });
    await totalHeld.opened;
    const markFirst = db.$transaction(async (tx) => {
      await edge(tx, source, other);
      await tx.node.create({ data: { id: generateId(), memoryId, loc: 'n2', name: 'n2' } as never });
      await tx.$executeRaw`SET CONSTRAINTS node_edge_mark_pending_fold IMMEDIATE`;
    }, { timeout: 30_000 });
    const settled = await Promise.allSettled([totalFirst, markFirst]);
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await mark(source)).toBe(3);
  });
});

describe('item 1: the totals the marker fold takes for itself', () => {
  /** Holds `lock` in a transaction of its own until `release` is called. */
  async function holding(lock: (tx: Tx) => Promise<unknown>) {
    const held = gate();
    const release = gate();
    let holderPid = 0;
    const done = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      holderPid = pid;
      await lock(tx);
      held.open();
      await release.opened;
    }, { timeout: 30_000 });
    await held.opened;
    return Object.assign(async () => { release.open(); await done; }, { pid: holderPid });
  }

  it('takes them in memory order, whatever order the nodes were written in', async () => {
    const [low, high] = [memoryId, siblingMemoryId].sort() as [string, string];
    await node('seed', low);
    await node('seed', high);
    await edge(db, source, a);
    const release = await holding((tx) => tx.$queryRaw`SELECT 1 FROM memory_node_totals WHERE memory_id = ${low} FOR UPDATE`);
    const writer = db.$transaction(async (tx) => {
      await edge(tx, source, b);
      await tx.node.create({ data: { id: generateId(), memoryId: high, loc: 'h', name: 'h' } as never });
      await tx.node.create({ data: { id: generateId(), memoryId: low, loc: 'l', name: 'l' } as never });
    }, { timeout: 30_000 });
    try {
      await waitForLockWaitersBlockedBy(db, release.pid);
      await expect(db.$queryRaw`SELECT 1 FROM memory_node_totals WHERE memory_id = ${high} FOR UPDATE NOWAIT`).resolves.toHaveLength(1);
    } finally {
      await release();
      await writer;
    }
  });

  it('gives a memory with no total row one to lock, before it takes a marker', async () => {
    const fresh = (await db.memory.create({ data: { name: 'Fresh', urn: 'marks6483.example:fresh', class: 'knowledge', organizationId: orgId } })).id;
    await edge(db, source, a);
    const release = await holding((tx) => tx.$queryRaw`SELECT 1 FROM node_edge_marks WHERE node_id = ${source} FOR UPDATE`);
    const writer = db.$transaction(async (tx) => {
      await edge(tx, source, b);
      await tx.node.create({ data: { id: generateId(), memoryId: fresh, loc: 'first', name: 'first' } as never });
    }, { timeout: 30_000 });
    try {
      await waitForLockWaitersBlockedBy(db, release.pid);
      // Waiting for the marker, the writer already holds the new memory's total: another first writer waits for it.
      await expect(db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
        await tx.$executeRaw`INSERT INTO memory_node_totals (memory_id, live_nodes) VALUES (${fresh}, 0) ON CONFLICT (memory_id) DO NOTHING`;
      })).rejects.toThrow(/lock timeout/);
    } finally {
      await release();
      await writer;
    }
    expect((await db.memoryNodeTotal.findUniqueOrThrow({ where: { memoryId: fresh } })).liveNodes).toBe(1n);
  });
});

describe('item 3: two transactions that write the edges of two nodes in opposite order', () => {
  it('the fold takes the markers in node order, whatever order the edges were written in', async () => {
    const [low, high] = ['00000000000000000000000000000001', 'ffffffffffffffffffffffffffffffff'];
    await node('low', memoryId, low);
    await node('high', memoryId, high);
    await edge(db, low, a);
    await edge(db, high, a);
    const holding = gate();
    const release = gate();
    let holderPid = 0;
    const holder = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      holderPid = pid;
      await tx.$queryRaw`SELECT 1 FROM node_edge_marks WHERE node_id = ${low} FOR UPDATE`;
      holding.open();
      await release.opened;
    }, { timeout: 30_000 });
    await holding.opened;
    const writer = db.$transaction(async (tx) => {
      await edge(tx, high, b);
      await edge(tx, low, b);
    }, { timeout: 30_000 });
    try {
      await waitForLockWaitersBlockedBy(db, holderPid);
      // Waiting for the low marker, the fold holds nothing of the high one.
      await expect(db.$queryRaw`SELECT 1 FROM node_edge_marks WHERE node_id = ${high} FOR UPDATE NOWAIT`).resolves.toHaveLength(1);
    } finally {
      release.open();
      await Promise.all([holder, writer]);
    }
    expect([await mark(low), await mark(high)]).toEqual([2, 2]);
  });

  /**
   * #6996 items 4 and 5: the overlap is forced, not hoped for. Both markers exist and a third transaction holds them; both
   * writers then wait at COMMIT (two lock waiters), and are released together. The lock is released in `finally`.
   */
  it('both commit, each marker counting both', async () => {
    await edge(db, source, a);
    await edge(db, other, a);
    const held = gate();
    const release = gate();
    let holderPid = 0;
    const holder = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      holderPid = pid;
      await tx.$queryRaw`SELECT 1 FROM node_edge_marks WHERE node_id IN (${source}, ${other}) FOR UPDATE`;
      held.open();
      await release.opened;
    }, { timeout: 30_000 });
    await held.opened;
    const writer = (first: string, second: string) => db.$transaction(async (tx) => {
      await edge(tx, first, a);
      await edge(tx, second, b);
    }, { timeout: 30_000 });
    const writers = [writer(source, other), writer(other, source)];
    try {
      await waitForLockWaitersBlockedBy(db, holderPid, 2);
    } finally {
      release.open();
    }
    await holder;
    expect((await Promise.allSettled(writers)).map((s) => s.status)).toEqual(['fulfilled', 'fulfilled']);
    // One seeded edge each (1), plus the two writers' one step each per node (2): 3 apiece.
    expect([await mark(source), await mark(other)]).toEqual([3, 3]);
  });
});

describe('item 2: the marker stays monotonic per node id across a hard delete and re-create', () => {
  it('a node re-created under the same id continues the count', async () => {
    const id = await node('reborn');
    await edge(db, id, a);
    await edge(db, id, b);
    expect(await mark(id)).toBe(2);
    await db.node.delete({ where: { id } });
    await node('reborn', memoryId, id);
    // One step past the value a read from before the delete holds: its edges are gone, so that read is stale.
    expect(await mark(id)).toBe(3);
    await edge(db, id, a);
    expect(await mark(id)).toBe(4);
  });

  it('the hard delete advances a marker once, whether or not the node still had edges, and in the same transaction as a re-create', async () => {
    const id = await node('emptied');
    const e = await edge(db, id, a);
    await db.edge.delete({ where: { id: e.id } });
    expect(await mark(id)).toBe(2);
    await db.$transaction(async (tx) => {
      await tx.node.delete({ where: { id } });
      await tx.node.create({ data: { id, memoryId, loc: 'emptied', name: 'emptied' } as never });
    });
    expect(await mark(id)).toBe(3);
  });

  it('a node with no recorded edge write gets no row from its hard delete', async () => {
    await db.node.delete({ where: { id: b } });
    expect(await db.nodeEdgeMark.count({ where: { nodeId: b } })).toBe(0);
  });

  it('a node written and hard-deleted in one transaction, with no marker yet, gets no row', async () => {
    const id = await node('brief');
    await db.$transaction(async (tx) => {
      await edge(tx, id, a);
      await tx.node.delete({ where: { id } });
    });
    expect(await db.nodeEdgeMark.count({ where: { nodeId: id } })).toBe(0);
  });
});

describe('#6996 item 7: the marker fold locks a memory total only for a memory whose count the transaction changes', () => {
  /**
   * Holds `memoryId`'s total row in a third transaction, then commits a transaction that writes an edge in the sibling memory
   * and either nets zero nodes in `memoryId` (create + hard delete) or adds one. The deferred folds run at COMMIT, so
   * `lock_timeout` makes a wait for the held total fail fast, by name, instead of hanging.
   */
  async function commitWhileTotalHeld(netZero: boolean) {
    // The seed gives `memoryId` a memory_node_totals row to hold (a memory with no row has nothing to lock).
    await node('seed', memoryId);
    expect(await db.memoryNodeTotal.count({ where: { memoryId } })).toBe(1);
    const sibSource = await node('sib-source', siblingMemoryId);
    const sibTarget = await node('sib-target', siblingMemoryId);
    const held = gate();
    const release = gate();
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM memory_node_totals WHERE memory_id = ${memoryId} FOR UPDATE`;
      held.open();
      await release.opened;
    }, { timeout: 30_000 });
    await held.opened;
    try {
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`;
        // The edge first, so the marker fold's event is queued before the total's and it is the marker fold that judges the
        // memory: the total's own fold would skip a net-zero change and leave the marker fold nothing to take.
        await edge(tx, sibSource, sibTarget, siblingMemoryId);
        const id = generateId();
        await tx.node.create({ data: { id, memoryId, loc: 'item-7', name: 'item-7' } as never });
        if (netZero) await tx.node.delete({ where: { id } });
      }, { timeout: 30_000 });
    } finally {
      release.open();
      await holder;
    }
    return sibSource;
  }

  it('a transaction whose node writes in one memory net to zero does not wait for that memory\'s total', async () => {
    const sibSource = await commitWhileTotalHeld(true);
    expect(await mark(sibSource)).toBe(1);
  });

  // The positive control: the same setup with a count that changes does wait, so the test above cannot pass for want of a lock.
  it('control: a transaction that changes that memory\'s count does wait for it', async () => {
    await expect(commitWhileTotalHeld(false)).rejects.toThrow(/lock timeout/);
  });
});

describe('item 6: the target triggers, with several sources and joint changes', () => {
  it('a soft delete and a restore of one target advance its same-memory sources only', async () => {
    const far = await node('far-source', siblingMemoryId);
    await edge(db, source, a);
    await edge(db, other, a);
    await edge(db, far, a, siblingMemoryId);
    const before = [await mark(source), await mark(other), await mark(far)];
    await db.node.update({ where: { id: a }, data: { deletedAt: new Date() } });
    expect([await mark(source), await mark(other), await mark(far)]).toEqual([before[0]! + 1, before[1]! + 1, before[2]]);
    await db.node.update({ where: { id: a }, data: { deletedAt: null } });
    expect([await mark(source), await mark(other), await mark(far)]).toEqual([before[0]! + 2, before[1]! + 2, before[2]]);
  });

  it('a source outside the memory its edge is held in does not advance with the target', async () => {
    // A legacy row the edge doors refuse to write: held in the target's memory, its source in another one.
    const far = await node('outside', siblingMemoryId);
    await edge(db, far, a, memoryId);
    await db.node.update({ where: { id: a }, data: { deletedAt: new Date() } });
    expect(await mark(far)).toBe(0);
  });

  it('a target that moves into its source\'s memory for the first time advances that source', async () => {
    const target = await node('arriving', siblingMemoryId);
    await edge(db, source, target);
    expect(await mark(source)).toBe(0);
    await db.node.update({ where: { id: target }, data: { memoryId } });
    expect(await mark(source)).toBe(1);
  });

  it('a source and its target soft-deleted in one statement advance the source once', async () => {
    await edge(db, source, a);
    await db.node.updateMany({ where: { id: { in: [source, a] } }, data: { deletedAt: new Date() } });
    expect(await mark(source)).toBe(2);
  });

  it('a source and its target moved together, their edge with them in one transaction, advance the source once', async () => {
    const e = await edge(db, source, a);
    await db.$transaction(async (tx) => {
      await tx.node.updateMany({ where: { id: { in: [source, a] } }, data: { memoryId: siblingMemoryId } });
      await tx.edge.update({ where: { id: e.id }, data: { memoryId: siblingMemoryId } });
    });
    expect(await mark(source)).toBe(2);
  });

  it('writing a target\'s deleted_at and memory_id unchanged moves no marker', async () => {
    await edge(db, source, a);
    await db.$executeRaw`UPDATE nodes SET deleted_at = deleted_at, memory_id = memory_id WHERE id = ${a}`;
    expect(await mark(source)).toBe(1);
  });
});

describe('item 5: the re-read after the marker is the loaders\' query, batched', () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers });

  async function run(query: string, variables: Record<string, unknown>, client: unknown = db) {
    const result = await server.executeOperation({ query, variables }, { contextValue: { workerCredential: null, db: client, userId, roles: [] } as Context });
    const single = (result.body as { singleResult: { data?: any; errors?: unknown } }).singleResult;
    expect(single.errors).toBeUndefined();
    return single.data;
  }

  /** `db`, counting the `edge.findMany` calls made through it. */
  function counting() {
    const count = { findMany: 0 };
    const edges = new Proxy(db.edge, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop !== 'findMany') return typeof value === 'function' ? value.bind(target) : value;
        return (...args: unknown[]) => { count.findMany++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
      },
    });
    const client = new Proxy(db, {
      get(target, prop) {
        if (prop === 'edge') return edges;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { client, count };
  }

  const LIST = (seq: string) => `query($memory: ID!) { findNodes(filter: { memoryRefs: [$memory] }) { hits { node { loc ${seq} outgoingEdges { loc target { loc } } } } } }`;

  beforeEach(async () => {
    for (const s of [source, other, b]) {
      await db.edge.create({ data: { id: generateId(), memoryId, sourceId: s, targetId: a, loc: `z-${s}` } });
      await db.edge.create({ data: { id: generateId(), memoryId, sourceId: s, targetId: a, loc: `a-${s}` } });
    }
  });

  it('a list read that selects both fields reads the edges of all its nodes in one query', async () => {
    const { client, count } = counting();
    const data = await run(LIST('edgeSetSeq'), { memory: memoryId }, client);
    expect(data.findNodes.hits).toHaveLength(4);
    expect(count.findMany).toBe(1);
  });

  it('the edge list is the same with and without edgeSetSeq selected, on a list and on a single node', async () => {
    const edgesOf = (hits: Array<{ node: { loc: string; outgoingEdges: unknown[] } }>) =>
      Object.fromEntries(hits.map((h) => [h.node.loc, h.node.outgoingEdges]));
    const withSeq = await run(LIST('edgeSetSeq'), { memory: memoryId });
    const without = await run(LIST(''), { memory: memoryId });
    expect(edgesOf(withSeq.findNodes.hits)).toEqual(edgesOf(without.findNodes.hits));
    const ONE = (seq: string) => `query($ref: ID!) { node(ref: $ref) { ${seq} outgoingEdges { loc target { loc } } } }`;
    const one = await run(ONE('edgeSetSeq'), { ref: source });
    expect(one.node.outgoingEdges).toEqual((await run(ONE(''), { ref: source })).node.outgoingEdges);
    expect(one.node.outgoingEdges.map((e: { loc: string }) => e.loc)).toEqual([`a-${source}`, `z-${source}`]);
  });

  it('a created node answers its edges in the same order with and without edgeSetSeq', async () => {
    const CREATE = (seq: string) => `mutation($input: CreateNodeInput!) { createNode(input: $input) { ${seq} outgoingEdges { name } } }`;
    const input = (loc: string) => ({ memoryRef: memoryId, loc, name: loc, edges: ['z', 'm', 'a'].map((name) => ({ targetRef: a, name })) });
    const withSeq = await run(CREATE('edgeSetSeq'), { input: input('made-1') });
    const without = await run(CREATE(''), { input: input('made-2') });
    // #6996 item 6: both against the list itself, so two creates that agree on a wrong order fail. The order is the display order
    // (edge loc, then id), so it is alphabetical here, where the edges' locs follow their names.
    const names = ['a', 'm', 'z'].map((name) => ({ name }));
    expect(withSeq.createNode.outgoingEdges).toEqual(names);
    expect(without.createNode.outgoingEdges).toEqual(names);
  });
});

describe('acceptance 7: the description counts transactions, not edge writes', () => {
  it('Node.edgeSetSeq says the marker advances once per committed transaction', async () => {
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const result = await server.executeOperation(
      { query: '{ __type(name: "Node") { fields { name description } } }' },
      { contextValue: { workerCredential: null, db, roles: [] } as Context },
    );
    const single = (result.body as { singleResult: { data?: any } }).singleResult;
    const description: string = single.data.__type.fields.find((f: { name: string }) => f.name === 'edgeSetSeq').description;
    expect(description.replace(/\s+/g, ' ')).toContain('every committed transaction that writes its outgoing edges');
  });
});
