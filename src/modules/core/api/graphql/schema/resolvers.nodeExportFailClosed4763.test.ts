/**
 * #4763: the node-content read gate shared by node(ref:) and nodeExport fails
 * CLOSED on a filter shape without an in-list. `memoryAccessFilter` always returns `{ memoryId: { in: ids } }`
 * for every principal kind (pinned at its source in resolvers.nodeExportRef4139.test.ts), so this branch is
 * defence in depth and unreachable today — which is exactly why it is pinned by MOCKING the one producer:
 * if that invariant ever breaks (a caller gains an unrestricted shape), node(ref:) must answer null and
 * nodeExport must refuse NODE_NOT_FOUND, never widen.
 *
 * #7053: a signed-in caller's read that names one memory asks `isMemoryReadableCached` about it and no longer the list, so
 * there are two producers. Each is broken in turn, for the reads that ask it: the one-memory gate for a person's
 * node(ref:), resolveUrn and one-ref nodeBatch; the list for nodeExport, for a nodeBatch over several memories, for an
 * unscoped loc, and for every read of a caller without a user.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

// The non-list shapes a broken memoryAccessFilter could plausibly return: no memoryId key at all, and a
// memoryId object without an `in` list. Both must refuse, on both surfaces, for a ref that IS readable
// under the real filter (the control test proves it, so the refusals below cannot pass for another reason).
let brokenFilterShape: Record<string, unknown> | null = null;
// Every call that reached the (possibly mocked) producer, so a refusal can be proven to have come
// THROUGH it rather than via some other path the mock does not intercept.
const filterCalls: Context[] = [];
/** What a broken one-memory gate answers instead of a boolean, and every memory it was asked about. */
let brokenGateAnswer: { value: unknown } | null = null;
const gateCalls: string[] = [];
vi.mock('./resolvers.helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./resolvers.helpers.js')>();
  return {
    ...actual,
    memoryAccessFilter: async (ctx: Context) => {
      filterCalls.push(ctx);
      return brokenFilterShape ?? actual.memoryAccessFilter(ctx);
    },
    isMemoryReadableCached: async (ctx: Context, memoryId: string) => {
      gateCalls.push(memoryId);
      return brokenGateAnswer ? brokenGateAnswer.value : actual.isMemoryReadableCached(ctx, memoryId);
    },
  };
});

const Q = resolvers.Query as any;
const LOC = 'docs:entry';
const urn = (m: { urn: string }, loc = LOC) => `hrn:node:${m.urn}:${loc}`;
let f: Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  const s = generateId().toLowerCase();
  const org = await db.organization.create({ data: { name: 'Fail-closed org', urn: `failclosed-${s}.example` } });
  const m = await db.memory.create({
    data: { name: 'pub', urn: `${org.urn}:pub`, class: 'knowledge', visibility: 'PUBLIC', organizationId: org.id },
  });
  const node = await db.node.create({ data: { memoryId: m.id, loc: LOC, name: 'n', content: 'secret pub', nodeType: 'record' } });
  // The row CARRIES the role: node(ref:)'s reconciled read demotes a context that merely asserts it.
  const admin = await db.user.create({ data: { id: generateId(), githubId: 47631, githubUsername: 'admin4763', roles: ['ADMIN'] } });
  const adminCtx = { db, roles: ['ADMIN'], userId: admin.id } as Context;
  const other = await db.memory.create({
    data: { name: 'other', urn: `${org.urn}:other`, class: 'knowledge', visibility: 'PUBLIC', organizationId: org.id },
  });
  const otherNode = await db.node.create({ data: { memoryId: other.id, loc: 'docs:other', name: 'o', content: 'other', nodeType: 'record' } });
  // A caller without a user: an App key, which lists its own App's memory.
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  const key = await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: '4763' } });
  const own = await db.memory.create({ data: { name: 'own', urn: `${org.urn}:own`, class: 'app', appId: app.id, organizationId: org.id } });
  const ownNode = await db.node.create({ data: { memoryId: own.id, loc: LOC, name: 'own', content: 'own', nodeType: 'record' } });
  const keyCtx = { db, roles: [], appId: app.id, appKeyId: key.id } as unknown as Context;
  return { pub: { ...m, nodeId: node.id }, other: { ...other, nodeId: otherNode.id }, own: { ...own, nodeId: ownNode.id }, adminCtx, keyCtx };
}

async function rejection(p: Promise<unknown>) {
  try { await p; return null; } catch (err) {
    return { code: (err as { code?: string }).code ?? (err as { extensions?: { code?: string } }).extensions?.code ?? null };
  }
}

/** What each read by reference answers: the ids it gives out. */
async function answers(m: { urn: string; nodeId: string }, ctx: Context, loc = LOC) {
  const fresh = () => ({ ...ctx }) as Context; // one request each: no memo carries over
  const batch = async (ref: string) => (await Q.nodeBatch({}, { refs: [ref] }, fresh())).nodes.map((n: { id: string }) => n.id);
  return {
    byUrn: (await Q.node({}, { ref: urn(m, loc) }, fresh()))?.id ?? null,
    byId: (await Q.node({}, { ref: m.nodeId }, fresh()))?.id ?? null,
    resolved: (await Q.resolveUrn({}, { urn: urn(m, loc) }, fresh()))?.id ?? null,
    batchByUrn: await batch(urn(m, loc)),
    batchById: await batch(m.nodeId),
  };
}
const all = (id: string) => ({ byUrn: id, byId: id, resolved: id, batchByUrn: [id], batchById: [id] });
const NONE = { byUrn: null, byId: null, resolved: null, batchByUrn: [], batchById: [] };

beforeEach(async () => { filterCalls.length = 0; gateCalls.length = 0; await cleanDb(db); f = await fixture(); });

describe('#4763 the shared read gate fails closed on a non-list filter shape', () => {
  it('control: with the real filter, both surfaces read the node', async () => {
    expect(await Q.node({}, { ref: urn(f.pub) }, f.adminCtx)).not.toBeNull();
    expect((await Q.nodeExport({}, { ref: urn(f.pub) }, f.adminCtx)).data).toContain('secret pub');
  });

  it.each([
    ['no memoryId key', {}],
    ['a memoryId object without an in-list', { memoryId: { notIn: [] } }],
  ] as const)('%s: every read that asks the list refuses, by PK and by URN', async (_name, shape) => {
    const { pub, other, own, adminCtx, keyCtx } = f;
    const several = async () => (await Q.nodeBatch({}, { refs: [pub.nodeId, other.nodeId] }, { ...adminCtx })).nodes.length;
    const unscoped = async () => (await Q.node({}, { ref: 'docs:other' }, { ...adminCtx }))?.id ?? null;
    // Controls: under the real list each of them reads.
    expect(await answers(own, keyCtx)).toEqual(all(own.nodeId));
    expect(await several()).toBe(2);
    expect(await unscoped()).toBe(other.nodeId);
    filterCalls.length = 0;
    brokenFilterShape = shape;
    try {
      expect(await answers(own, keyCtx)).toEqual(NONE);
      expect(await several()).toBe(0);
      expect(await unscoped()).toBeNull();
      for (const ref of [urn(f.pub), f.pub.nodeId]) {
        expect(await rejection(Q.nodeExport({}, { ref }, f.adminCtx))).toMatchObject({ code: 'NODE_NOT_FOUND' });
      }
    } finally {
      brokenFilterShape = null;
    }
    // The mock was reached: the refusals above came through the mocked producer, not around it.
    expect(filterCalls.length).toBe(5 + 1 + 1 + 2);
  });
});

describe('#7053 the one-memory gate fails closed on an answer that is not a plain yes', () => {
  it('control: with the real gate a person reads through it, and the list is never asked', async () => {
    expect(await answers(f.pub, f.adminCtx)).toEqual(all(f.pub.nodeId));
    expect(filterCalls).toEqual([]);
    expect(new Set(gateCalls)).toEqual(new Set([f.pub.id]));
  });

  it.each([
    ['no answer', undefined], ['null', null], ['an object', {}], ['an empty list', []], ['a filter', { memoryId: {} }],
    ['the id', 'memory-id'], ['a number', 1], ['a plain no', false],
  ])('%s: node(ref:), resolveUrn and a one-ref nodeBatch refuse', async (_name, value) => {
    brokenGateAnswer = { value };
    try {
      expect(await answers(f.pub, f.adminCtx)).toEqual(NONE);
    } finally {
      brokenGateAnswer = null;
    }
    // #48: eight, not five: node(ref:), resolveUrn and the one-ref nodeBatch each go through the shared node resolver, which asks this
    // gate once for the ref it resolves (three more calls); the other two reads do not resolve a ref. Each read is still refused by its
    // gate question, before any transaction
    expect(gateCalls).toHaveLength(8);
    expect(filterCalls).toEqual([]);
  });

  it('nodeExport does not ask it: its reads stay on the list', async () => {
    brokenGateAnswer = { value: {} };
    try {
      await Q.nodeExport({}, { ref: f.pub.nodeId }, f.adminCtx);
    } finally {
      brokenGateAnswer = null;
    }
    // #48: the one gate call is the shared node resolver's own (it judges the ref it resolves); nodeExport's READ still asks only the list.
    expect(gateCalls).toHaveLength(1);
    expect(filterCalls).toHaveLength(1);
  });
});
