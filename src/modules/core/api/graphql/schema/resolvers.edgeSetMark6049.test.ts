/**
 * hadron-server#6049 (gate: CHECKED T2 + security, amended for removeEdge): a node's edge-set freshness marker. Every write to a
 * node's OUTGOING edges held in its own memory advances it; the edge save returns it (createEdge / updateEdge as
 * `Edge.sourceEdgeSetSeq`, `removeEdge` as `EdgeRemoval.sourceEdgeSetSeq`), and the node read returns it (`Node.edgeSetSeq`).
 * It is not a revision (rulings 0149 / 0198, cor:dmo:060:04), an incoming edge never moves it (cor:api:140:03), and the value
 * a save returns is the one its own transaction left.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { settleEdgeSetMark } from '../../../lib/edgeSetMark.js';
import { concealedInstallNode } from './installConcealment.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const M = resolvers.Mutation as any;
const R = resolvers as any;
let userId: string, otherId: string, orgId: string, memoryId: string, otherMemoryId: string, siblingMemoryId: string;
let source: any, a: any, b: any, foreign: any;
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: [] });
const otherCtx = (): Context => ({ workerCredential: null, db, userId: otherId, roles: [] });

/** The marker as a reader of the node sees it, through the node read's own field resolver. */
async function mark(node: { id: string }, as: () => Context = ctx): Promise<number | null> {
  const row = await db.node.findUniqueOrThrow({ where: { id: node.id } });
  return R.Node.edgeSetSeq(row, {}, as());
}
const revisionOf = async (node: { id: string }) => {
  const row = await db.node.findUniqueOrThrow({ where: { id: node.id } });
  return { revision: await R.Node.revision(row, {}, ctx()), count: await db.nodeRevision.count({ where: { nodeId: node.id } }) };
};
const mkNode = (memory: string, loc: string, as: () => Context = ctx, extra: Record<string, unknown> = {}) =>
  M.createNode(null, { input: { memoryRef: memory, loc, name: loc, ...extra } }, as());

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Edge marks', urn: 'edgemarks6049.example' } });
  orgId = org.id;
  userId = (await db.user.create({ data: { handle: 'edgemarks6049-admin', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({ data: { name: 'Marks', urn: 'edgemarks6049.example:marks', class: 'knowledge', organizationId: org.id } })).id;
  siblingMemoryId = (await db.memory.create({ data: { name: 'Sibling', urn: 'edgemarks6049.example:sibling', class: 'knowledge', organizationId: org.id } })).id;
  // A second tenant: its memory the first user cannot read.
  const other = await db.organization.create({ data: { name: 'Other', urn: 'edgemarks6049-other.example' } });
  otherId = (await db.user.create({ data: { handle: 'edgemarks6049-other', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: other.id, userId: otherId, role: 'ADMIN' } });
  otherMemoryId = (await db.memory.create({ data: { name: 'Other', urn: 'edgemarks6049-other.example:other', class: 'knowledge', organizationId: other.id } })).id;
  [source, a, b] = await Promise.all(['source', 'a', 'b'].map((loc) => mkNode(memoryId, loc)));
  foreign = await mkNode(otherMemoryId, 'foreign', otherCtx);
});

describe('#6049 the GraphQL edge doors advance the marker and return it', () => {
  it('createEdge returns the value its own transaction left, and the node read shows it', async () => {
    expect(await mark(source)).toBe(0);
    const e = await M.createEdge(null, { sourceRef: source.id, targetRef: a.id, name: 'uses' }, ctx());
    const returned = await R.Edge.sourceEdgeSetSeq(e, {}, ctx());
    expect(returned).toBe(1);
    expect(await mark(source)).toBe(returned);
    const e2 = await M.createEdge(null, { sourceRef: source.id, targetRef: b.id, name: 'uses' }, ctx());
    expect(await R.Edge.sourceEdgeSetSeq(e2, {}, ctx())).toBe(2);
    expect(await mark(source)).toBe(2);
  });

  it('updateEdge advances it and returns it', async () => {
    const e = await M.createEdge(null, { sourceRef: source.id, targetRef: a.id, name: 'uses' }, ctx());
    const before = (await mark(source))!;
    const u = await M.updateEdge(null, { edgeRef: e.id, name: 'needs' }, ctx());
    expect(await R.Edge.sourceEdgeSetSeq(u, {}, ctx())).toBe(before + 1);
    expect(await mark(source)).toBe(before + 1);
  });

  it('deleteEdge (a listed writer, its Boolean answer unchanged) advances it', async () => {
    const e = await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    const before = (await mark(source))!;
    expect(await M.deleteEdge(null, { edgeRef: e.id }, ctx())).toBe(true);
    expect(await mark(source)).toBe(before + 1);
  });

  it('removeEdge advances it and returns the post-write value', async () => {
    const e = await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    const before = (await mark(source))!;
    const removed = await M.removeEdge(null, { edgeRef: e.id }, ctx());
    expect(removed).toEqual({ deleted: true, sourceEdgeSetSeq: before + 1 });
    expect(await mark(source)).toBe(before + 1);
    expect(await db.edge.count({ where: { id: e.id, deletedAt: null } })).toBe(0);
  });

  it('a refused removeEdge answers exactly what deleteEdge answers, writes nothing and returns no marker', async () => {
    const theirs = await mkNode(otherMemoryId, 'theirs', otherCtx);
    const hidden = await M.createEdge(null, { sourceRef: foreign.id, targetRef: theirs.id }, otherCtx());
    const refusal = async (fn: () => Promise<unknown>) => {
      try { await fn(); return 'NO_ERROR'; } catch (e: any) { return JSON.stringify({ message: e.message, extensions: e.extensions }); }
    };
    for (const ref of [hidden.id, generateId(), `hrn:edge:edgemarks6049-other.example:other:${hidden.loc}`]) {
      const viaDelete = await refusal(() => M.deleteEdge(null, { edgeRef: ref }, ctx()));
      const viaRemove = await refusal(() => M.removeEdge(null, { edgeRef: ref }, ctx()));
      expect(viaDelete).not.toBe('NO_ERROR');
      expect(viaRemove).toBe(viaDelete);
    }
    expect(await db.edge.count({ where: { id: hidden.id, deletedAt: null } })).toBe(1);
    expect(await mark(foreign, otherCtx)).toBe(1);
  });

  it('an edge read other than the save carries no marker', async () => {
    const e = await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    const read = await R.Query.edge(null, { ref: e.id }, ctx());
    expect(await R.Edge.sourceEdgeSetSeq(read, {}, ctx())).toBeNull();
    const row = await db.edge.findUniqueOrThrow({ where: { id: e.id } });
    expect(await R.Edge.sourceEdgeSetSeq(row, {}, ctx())).toBeNull();
  });
});

describe('#6049 every other writer of a node\'s outgoing edges advances it', () => {
  it('inline edges on a node write (updateNode edges), deletion by omission included', async () => {
    await M.updateNode(null, { input: { ref: source.id, edges: [{ targetRef: a.id, name: 'uses' }] } }, ctx());
    expect(await mark(source)).toBe(1);
    await M.updateNode(null, { input: { ref: source.id, edges: [] } }, ctx());
    expect(await mark(source)).toBe(2);
  });

  it('derived INCLUDE edges from a content write', async () => {
    await M.updateNode(null, { input: { ref: source.id, content: 'before {{> a}} after' } }, ctx());
    expect(await db.edge.count({ where: { sourceId: source.id, governedKind: 'INCLUDE', deletedAt: null } })).toBe(1);
    expect(await mark(source)).toBe(1);
    await M.updateNode(null, { input: { ref: source.id, content: 'no tag now' } }, ctx());
    expect(await db.edge.count({ where: { sourceId: source.id, governedKind: 'INCLUDE', deletedAt: null } })).toBe(0);
    expect(await mark(source)).toBe(2);
  });

  it('an edge removed by a hard delete of its target', async () => {
    await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    const before = (await mark(source))!;
    await M.deleteNode(null, { nodeRef: a.id, hard: true }, ctx());
    expect(await db.edge.count({ where: { sourceId: source.id } })).toBe(0);
    expect(await mark(source)).toBe(before + 1);
  });

  it('edges rehomed by a move of their source to another memory', async () => {
    await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    const before = (await mark(source))!;
    await M.moveNode(null, { sourceRef: source.id, targetMemoryRef: siblingMemoryId }, ctx());
    expect((await db.edge.findFirstOrThrow({ where: { sourceId: source.id } })).memoryId).toBe(siblingMemoryId);
    expect(await mark(source)).toBeGreaterThan(before);
  });
});

describe('#6049 what the marker is not', () => {
  it('an edge-only write appends no revision and leaves the revision token alone', async () => {
    const before = await revisionOf(source);
    const e = await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    await M.updateEdge(null, { edgeRef: e.id, name: 'renamed' }, ctx());
    await M.updateNode(null, { input: { ref: source.id, expectedRevision: before.revision, edges: [{ targetRef: b.id }] } }, ctx());
    await M.removeEdge(null, { edgeRef: (await db.edge.findFirstOrThrow({ where: { sourceId: source.id, deletedAt: null } })).id }, ctx());
    expect(await revisionOf(source)).toEqual(before);
    expect(await mark(source)).toBe(4);
  });

  it('a revision restore never moves it back', async () => {
    await M.updateNode(null, { input: { ref: source.id, content: 'second' } }, ctx());
    await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    const before = (await mark(source))!;
    const first = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: source.id }, orderBy: { revNo: 'asc' } });
    await M.restoreNodeRevision(null, { nodeRevRef: first.id }, ctx());
    expect(await mark(source)).toBe(before);
  });

  it('an incoming edge written from a memory the reader cannot read leaves the node\'s marker as it was', async () => {
    // The other tenant may read the first memory for this write only (its target): grant via a share is not needed for the
    // pin, so write the edge row as the platform would, held in the other memory (the source side).
    const before = await mark(source);
    await db.edge.create({ data: { id: generateId(), memoryId: otherMemoryId, sourceId: foreign.id, targetId: source.id, loc: 'into-source' } });
    expect(await mark(source)).toBe(before);
    // ... nor the writer's own source node: its target is in another memory (SEC10 P2-1, the pins below).
    expect(await mark(foreign, otherCtx)).toBe(0);
  });

  // SEC10 P2-1 at b04267ed (gate acceptance 5): the mirror of the pin above. An OUTGOING edge to a target in another memory
  // is hidden from a reader who cannot list that memory, so writing it, changing it, deleting it or hard-deleting its
  // target must not move the marker that reader sees; the save answers null, so its writer re-reads.
  describe('an outgoing edge to a target in another memory', () => {
    let far: any;
    beforeEach(async () => { far = await mkNode(siblingMemoryId, 'far'); });

    it('createEdge leaves the marker and answers null', async () => {
      const e = await M.createEdge(null, { sourceRef: source.id, targetRef: far.id, name: 'uses' }, ctx());
      expect(await R.Edge.sourceEdgeSetSeq(e, {}, ctx())).toBeNull();
      expect(await mark(source)).toBe(0);
    });

    it('updateEdge and removeEdge leave the marker and answer null', async () => {
      const e = await M.createEdge(null, { sourceRef: source.id, targetRef: far.id, name: 'uses' }, ctx());
      const u = await M.updateEdge(null, { edgeRef: e.id, name: 'needs' }, ctx());
      expect(await R.Edge.sourceEdgeSetSeq(u, {}, ctx())).toBeNull();
      expect((await M.removeEdge(null, { edgeRef: e.id }, ctx())).sourceEdgeSetSeq).toBeNull();
      expect(await mark(source)).toBe(0);
    });

    it('the hard delete of the far target leaves the marker', async () => {
      await M.createEdge(null, { sourceRef: source.id, targetRef: far.id }, ctx());
      await M.deleteNode(null, { nodeRef: far.id, hard: true, cascadeCrossMemoryEdges: true }, ctx());
      expect(await db.edge.count({ where: { sourceId: source.id } })).toBe(0);
      expect(await mark(source)).toBe(0);
    });

    it('control: a same-memory edge written beside it still moves the marker', async () => {
      await M.createEdge(null, { sourceRef: source.id, targetRef: far.id }, ctx());
      await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
      expect(await mark(source)).toBe(1);
    });
  });

  it('an edge leaving its source node\'s memory counts as a write to the node\'s edge set (the row before the write)', async () => {
    const e = await M.createEdge(null, { sourceRef: source.id, targetRef: a.id }, ctx());
    const before = (await mark(source))!;
    // Rehomed to another memory while the source stays: the node's listed set loses it, so the marker must move.
    await db.edge.update({ where: { id: e.id }, data: { memoryId: siblingMemoryId } });
    expect(await mark(source)).toBe(before + 1);
  });

  it('an edge held outside its source node\'s memory moves no marker, and settling it answers none', async () => {
    // A legacy row: the edge sits in the sibling memory while its source is in `memoryId`. The edge doors refuse to write
    // such a row (assertEdgeWriteMemory), so it changes only outside them; no change to it moves the marker.
    const held = await db.edge.create({ data: { id: generateId(), memoryId: siblingMemoryId, sourceId: source.id, targetId: a.id, loc: 'held-elsewhere' } });
    await db.edge.update({ where: { id: held.id }, data: { name: 'x' } });
    await db.edge.delete({ where: { id: held.id } });
    expect(await mark(source)).toBe(0);
    // The save-side null: a door that wrote such an edge would hand back no marker.
    expect(await db.$transaction((tx) => settleEdgeSetMark(tx, source.id, siblingMemoryId, a.id))).toBeNull();
    expect(await db.$transaction((tx) => settleEdgeSetMark(tx, source.id, memoryId, a.id))).toBe(0);
  });
});

describe('#6049 concurrency', () => {
  it('two commits that write one node\'s edges get two different values, in commit order', async () => {
    let wrote!: () => void, release!: () => void;
    const firstWrote = new Promise<void>((r) => { wrote = r; });
    const secondCommitted = new Promise<void>((r) => { release = r; });
    const save = (tx: Parameters<typeof settleEdgeSetMark>[0], target: string, loc: string) =>
      tx.edge.create({ data: { id: generateId(), memoryId, sourceId: source.id, targetId: target, loc } });
    // Writes first and commits second: its value is the later one.
    const writesFirst = db.$transaction(async (tx) => {
      await save(tx, a.id, 'x');
      wrote();
      await secondCommitted;
      return settleEdgeSetMark(tx, source.id, memoryId, a.id);
    }, { timeout: 30_000 });
    // #6996 item 4: released in `finally`, so a second transaction that throws fails here at once and does not leave the
    // first one waiting out its 30 s transaction timeout.
    let commitsFirst: number | null;
    try {
      await firstWrote;
      commitsFirst = await db.$transaction(async (tx) => {
        await save(tx, b.id, 'y');
        return settleEdgeSetMark(tx, source.id, memoryId, b.id);
      });
    } finally {
      release();
    }
    expect([commitsFirst, await writesFirst]).toEqual([1, 2]);
    expect(await mark(source)).toBe(2);
  });

  /**
   * #6996 item 3: the same through the door. Two `createEdge` mutations on one source, both held at their COMMIT (the marker
   * fold waits for the marker row a third transaction holds), are released together: they get the two next values, and the
   * node read shows the larger.
   */
  it('two createEdge mutations on one source, both held at commit, get the two next values', async () => {
    await M.createEdge(null, { sourceRef: source.id, targetRef: a.id, name: 'seed' }, ctx());
    expect(await mark(source)).toBe(1);
    let held!: () => void, release!: () => void;
    const holding = new Promise<void>((r) => { held = r; });
    const released = new Promise<void>((r) => { release = r; });
    let holderPid!: number;
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM node_edge_marks WHERE node_id = ${source.id} FOR UPDATE`;
      holderPid = await backendPid(tx);
      held();
      await released;
    }, { timeout: 30_000 });
    await holding;
    const saves = [b, a].map((target, i) => M.createEdge(null, { sourceRef: source.id, targetRef: target.id, name: `race-${i}` }, ctx()));
    // Settled at once, so a failure of the wait below is not masked by a rejection nobody is awaiting yet.
    const settled = Promise.allSettled(saves);
    try {
      await waitForLockWaitersBlockedBy(db, holderPid, 2);
    } finally {
      release();
    }
    await holder;
    await settled;
    const results = await Promise.all(saves);
    const values = await Promise.all(results.map((e) => R.Edge.sourceEdgeSetSeq(e, {}, ctx())));
    expect([...values].sort((x, y) => x - y)).toEqual([2, 3]);
    expect(await mark(source)).toBe(3);
  });

  it('an edge write then a row lock, against the row lock then an edge write on the same node, both commit', async () => {
    let locked!: () => void;
    const holds = new Promise<void>((r) => { locked = r; });
    const rowLock = (tx: Pick<typeof db, '$executeRaw'>) => tx.$executeRaw`UPDATE organizations SET updated_at = now() WHERE id = ${orgId}`;
    const edge = (tx: Pick<typeof db, 'edge'>, target: string, loc: string) =>
      tx.edge.create({ data: { id: generateId(), memoryId, sourceId: source.id, targetId: target, loc } });
    const rowFirst = db.$transaction(async (tx) => {
      await rowLock(tx);
      locked();
      await waitForLockWaitersBlockedBy(db, await backendPid(tx));
      await edge(tx, a.id, 'row-first');
    }, { timeout: 30_000 });
    await holds;
    const edgeFirst = db.$transaction(async (tx) => {
      await edge(tx, b.id, 'edge-first');
      await rowLock(tx);
    }, { timeout: 30_000 });
    await Promise.all([rowFirst, edgeFirst]);
    expect(await mark(source)).toBe(2);
  });

  it('a transaction leaves nothing pending once committed, and holds no marker row before its commit', async () => {
    await db.$transaction(async (tx) => {
      await tx.edge.create({ data: { id: generateId(), memoryId, sourceId: source.id, targetId: a.id, loc: 'pending' } });
      // Another connection reads the committed marker without waiting on this transaction.
      expect(await mark(source)).toBe(0);
    });
    expect(await mark(source)).toBe(1);
    expect(await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM node_edge_mark_pending`).toEqual([{ n: 0n }]);
  });
});

/**
 * BLIND F1 at b04267ed: a node read returns the marker and the edges from two statements. A save that commits between them
 * must never be counted by the marker unless the edges show it (a false "fresh"). The save is committed at the moment the
 * read asks for the marker; with the marker read first, the edges then show it too.
 */
describe('#6049 a node read never returns a marker newer than the edges it returns', () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers });

  async function readWithSaveAtMarkerRead(query: string) {
    let committed = false;
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === '$queryRaw') {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            if (!committed && strings.join('').includes('node_edge_marks')) {
              committed = true;
              await M.createEdge(null, { sourceRef: source.id, targetRef: b.id, name: 'raced' }, ctx());
            }
            return (target.$queryRaw as any)(strings, ...values);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const result = await server.executeOperation({ query, variables: { ref: source.id } }, { contextValue: { workerCredential: null, db: racing, userId, roles: [] } as Context });
    expect(result.body.kind).toBe('single');
    const single = (result.body as { singleResult: { data?: any; errors?: unknown } }).singleResult;
    expect(single.errors).toBeUndefined();
    expect(committed).toBe(true);
    return single.data.node as { edgeSetSeq: number; outgoingEdges: Array<{ id: string }> };
  }

  beforeEach(async () => {
    await M.createEdge(null, { sourceRef: source.id, targetRef: a.id, name: 'uses' }, ctx());
    expect(await mark(source)).toBe(1);
  });

  for (const [order, query] of [
    ['edges first', 'query($ref: ID!) { node(ref: $ref) { outgoingEdges { id } edgeSetSeq } }'],
    ['marker first', 'query($ref: ID!) { node(ref: $ref) { edgeSetSeq outgoingEdges { id } } }'],
    ['through a fragment and an alias', 'query($ref: ID!) { node(ref: $ref) { outgoingEdges { id } ...M } } fragment M on Node { seq: edgeSetSeq }'],
  ] as const) {
    it(`selection order: ${order}`, async () => {
      const node = await readWithSaveAtMarkerRead(query);
      const seq = (node as any).edgeSetSeq ?? (node as any).seq;
      // Each step of this node's marker added one edge: marker n describes exactly n edges.
      expect(node.outgoingEdges.length, `marker ${seq} with ${node.outgoingEdges.length} edges: a false "fresh"`).toBeGreaterThanOrEqual(seq);
    });
  }
});

/** BLIND F3 at b04267ed: the views that list no edges of the node's own answer no marker. */
describe('#6049 views that do not list the node\'s own edges answer null', () => {
  beforeEach(async () => {
    await M.createEdge(null, { sourceRef: source.id, targetRef: a.id, name: 'uses' }, ctx());
  });

  it('an install-concealed write response', async () => {
    const row = await db.node.findUniqueOrThrow({ where: { id: source.id } });
    expect(await R.Node.edgeSetSeq(row, {}, ctx())).toBe(1);
    expect(await R.Node.edgeSetSeq(concealedInstallNode(row as never), {}, ctx())).toBeNull();
  });

  it('an inherited read (the base node\'s marker does not describe the edges it lists)', async () => {
    const row = await db.node.findUniqueOrThrow({ where: { id: source.id } });
    const inherited = { ...row, inheritedFrom: { agentUrn: 'hrn:agent:edgemarks6049.example:base', via: memoryId } };
    expect(await R.Node.edgeSetSeq(inherited, {}, ctx())).toBeNull();
  });
});
