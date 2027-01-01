/**
 * #9342 (S6 of #2213, cor:api:120:04), PR 1: `Node.outgoingEdgesPage` / `Node.incomingEdgesPage` and `CommentThread.repliesPage`.
 *
 * The rule under test: the pages of a node's edges, joined, are exactly the old field `Node.outgoingEdges` / `incomingEdges` in the
 * old field's own order (loc, then id), and `total` is that list's length, for every reader and every shape of edge the old field
 * judges. The old field is the oracle: each case reads both and compares.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from './resolvers.js';
import { typeDefs } from './typeDefs.js';
import { BATCH_READ_MAX_EDGES } from '../../../../modules/core/lib/batchRead.js';

const schema = buildSchema(typeDefs);
async function run(source: string, ctx: Context) {
  return graphql({
    schema, source, contextValue: ctx,
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const resolver = fields?.[info.fieldName];
      return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
}
const context = (userId?: string, roles: Context['roles'] = []): Context => ({ db, userId, roles }) as Context;

type Dir = 'outgoing' | 'incoming';
const DIRS: Dir[] = ['outgoing', 'incoming'];
type EdgeRow = { id: string; name: string };

/** The old field's rows, in its order. */
async function oldList(nodeId: string, dir: Dir, ctx: Context): Promise<EdgeRow[]> {
  const r = await run(`{ node(ref: "${nodeId}") { ${dir}Edges { id name } } }`, ctx);
  expect(r.errors).toBeUndefined();
  return (r.data as any).node[`${dir}Edges`];
}
type Page = { items: EdgeRow[]; total: number; hasMore: boolean };
async function onePage(nodeId: string, dir: Dir, ctx: Context, limit: number | null, offset: number | null): Promise<Page> {
  const parts = [limit === null ? '' : `limit: ${limit}`, offset === null ? '' : `offset: ${offset}`].filter(Boolean);
  const args = parts.length ? `(${parts.join(', ')})` : '';
  const r = await run(`{ node(ref: "${nodeId}") { ${dir}EdgesPage${args} { items { id name } total hasMore } } }`, ctx);
  expect(r.errors).toBeUndefined();
  return (r.data as any).node[`${dir}EdgesPage`];
}
/** Every page of `size`, joined; each page must carry the same total. */
async function joined(nodeId: string, dir: Dir, ctx: Context, size = 7): Promise<{ rows: EdgeRow[]; total: number }> {
  const rows: EdgeRow[] = [];
  let total = -1;
  for (let offset = 0; ; offset += size) {
    const page = await onePage(nodeId, dir, ctx, size, offset);
    if (total >= 0) expect(page.total).toBe(total);
    total = page.total;
    rows.push(...page.items);
    expect(page.hasMore).toBe(offset + page.items.length < page.total);
    if (!page.hasMore) return { rows, total };
  }
}
/** The one rule: pages joined equal the old field, and total is its length. */
async function expectParity(nodeId: string, ctx: Context) {
  for (const dir of DIRS) {
    const old = await oldList(nodeId, dir, ctx);
    const got = await joined(nodeId, dir, ctx);
    expect(got.rows.map((e) => e.id)).toEqual(old.map((e) => e.id));
    expect(got.total).toBe(old.length);
  }
}

let orgId: string, alice: string, member: string, owner: string, admin: string, outsider: string;
let shared: string, near: string, sibling: string;
const memory = (slug: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `ep9342:${slug}`, vectorIndexEnabled: false, ...data } as never }).then((m) => m.id);
const edge = (name: string, memoryId: string, sourceId: string, targetId: string, loc = `far-loc:${name}`) =>
  db.edge.create({ data: { id: generateId(), loc, name, memoryId, sourceId, targetId, createdBy: alice } as never });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'ep9342', urn: 'ep9342' } })).id;
  const user = async (handle: string, role?: 'READER' | 'OWNER', roles: string[] = []) => {
    const u = await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: roles as never } });
    if (role) await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: u.id, role } });
    return u.id;
  };
  alice = await user('ep9342-alice', 'READER');
  member = await user('ep9342-member', 'READER');
  owner = await user('ep9342-owner', 'OWNER');
  admin = await user('ep9342-admin', undefined, ['ADMIN']);
  outsider = await user('ep9342-outsider');
  shared = await memory('shared', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  near = (await createDbNode(db, { loc: 'near', memoryId: shared })).id;
  sibling = (await createDbNode(db, { loc: 'sibling', memoryId: shared })).id;
});

describe('#9342 edge pages: size, total and order', () => {
  it('a node with 45 edges in one direction: 20, total 45, hasMore; pages joined equal the old field (loc, then id)', async () => {
    // A loc is unique within one memory, so a tie on loc only arises across memories: a second readable memory holds edges of the
    // same locs, and the id is what makes the order total.
    const other = await memory('other', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    for (let i = 0; i < 40; i++) {
      await edge(`e${i}`, shared, near, sibling, `loc:${String(i).padStart(2, '0')}`);
      await edge(`back${i}`, shared, sibling, near, `back:${String(i).padStart(2, '0')}`);
    }
    for (let i = 0; i < 5; i++) {
      await edge(`tie${i}`, other, near, sibling, `loc:${String(i).padStart(2, '0')}`);
      await edge(`backtie${i}`, other, sibling, near, `back:${String(i).padStart(2, '0')}`);
    }
    const first = await onePage(near, 'outgoing', context(member), null, null);
    expect([first.items.length, first.total, first.hasMore]).toEqual([20, 45, true]);
    const second = await onePage(near, 'outgoing', context(member), null, 40);
    expect([second.items.length, second.total, second.hasMore]).toEqual([5, 45, false]);
    await expectParity(near, context(member));
    expect((await onePage(near, 'incoming', context(member), null, null)).total).toBe(45);
  });

  it('limit 0 counts only; a limit over 200 is served as 200; a page past the end is empty with the total', async () => {
    await db.edge.createMany({ data: Array.from({ length: 230 }, (_, i) =>
      ({ id: generateId(), loc: `bulk:${String(i).padStart(3, '0')}`, name: `bulk-${i}`, memoryId: shared, sourceId: near, targetId: sibling })) as never });
    const count = await onePage(near, 'outgoing', context(member), 0, null);
    expect([count.items, count.total, count.hasMore]).toEqual([[], 230, true]);
    const big = await onePage(near, 'outgoing', context(member), 5000, null);
    expect([big.items.length, big.total, big.hasMore]).toEqual([200, 230, true]);
    const past = await onePage(near, 'outgoing', context(member), 20, 300);
    expect([past.items, past.total, past.hasMore]).toEqual([[], 230, false]);
  });
});

const READERS: Array<[string, () => Context]> = [
  ['an org member', () => context(member)],
  ['the org owner', () => context(owner)],
  ['a platform admin', () => context(admin, ['ADMIN'])],
];
const SHAPES: Array<[string, () => Record<string, unknown>]> = [
  ['personal, user-owned', () => ({ class: 'personal', userId: alice, ownerUserId: alice })],
  ['private, user-owned', () => ({ class: 'private', userId: alice, ownerUserId: alice })],
  ['personal, org-owned', () => ({ class: 'personal', userId: alice, organizationId: orgId })],
  ['private, org-owned', () => ({ class: 'private', userId: alice, organizationId: orgId })],
];

describe.each(SHAPES)('#9342 a far end in a %s memory: the pages answer as the old field does', (_shape, shape) => {
  let mem: string, far: string;
  beforeEach(async () => {
    mem = await memory('far-slug', shape());
    far = (await createDbNode(db, { loc: 'far-loc', memoryId: mem })).id;
    await edge('same-in', shared, sibling, near);
    await edge('same-out', shared, near, sibling);
    await edge('far-in', mem, far, near);
    await edge('far-out', shared, near, far);
    // An edge held by the far memory between two nodes of the readable one: the old field hides it.
    await edge('held-elsewhere', mem, sibling, near);
  });

  it.each([...READERS, ['the memory owner', () => context(alice)] as [string, () => Context]])('%s', async (_who, ctx) => {
    await expectParity(near, ctx());
  });

  it('the paired edge-hiding cases: the hidden edges are neither in a page nor in the total', async () => {
    for (const ctx of [context(member), context(owner)]) {
      for (const dir of DIRS) {
        const page = await onePage(near, dir, ctx, 200, 0);
        expect(page.total).toBe(1);
        expect(page.items.map((e) => e.name)).toEqual([dir === 'outgoing' ? 'same-out' : 'same-in']);
      }
    }
    const owned = await onePage(near, 'incoming', context(alice), 200, 0);
    expect(owned.total).toBe(3);
  });

  it('a soft-deleted far node: the owner still lists the live edge, the member does not', async () => {
    await db.node.update({ where: { id: far }, data: { deletedAt: new Date() } });
    await expectParity(near, context(member));
    await expectParity(near, context(alice));
  });
});

describe('#9342 edge pages: the states the old field judges', () => {
  it('a soft-deleted edge is not listed or counted; a live edge to a soft-deleted node still is', async () => {
    await edge('live', shared, near, sibling);
    const gone = await edge('gone', shared, near, sibling);
    await db.edge.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const dead = (await createDbNode(db, { loc: 'dead', memoryId: shared })).id;
    await edge('to-dead', shared, near, dead);
    await db.node.update({ where: { id: dead }, data: { deletedAt: new Date() } });
    const old = await oldList(near, 'outgoing', context(member));
    expect(old.map((e) => e.name).sort()).toEqual(['live', 'to-dead']);
    await expectParity(near, context(member));
  });

  it('an edge moved across memories: the stored Edge.memoryId and the far end are both judged', async () => {
    const other = await memory('other', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    const priv = await memory('priv', { class: 'private', userId: alice, ownerUserId: alice });
    const o = (await createDbNode(db, { loc: 'o', memoryId: other })).id;
    await edge('in-other', other, near, o);
    await edge('now-held-privately', priv, near, sibling);
    await edge('held-in-readable-far-private', shared, near, (await createDbNode(db, { loc: 'p', memoryId: priv })).id);
    for (const ctx of [context(member), context(alice)]) await expectParity(near, ctx);
    expect((await onePage(near, 'outgoing', context(member), 200, 0)).items.map((e) => e.name)).toEqual(['in-other']);
  });

  it('a PUBLIC memory read by an outsider and by an anonymous reader', async () => {
    await db.memory.update({ where: { id: shared }, data: { visibility: 'PUBLIC' } });
    const mem = await memory('far-slug', { class: 'private', userId: alice, ownerUserId: alice });
    const far = (await createDbNode(db, { loc: 'far', memoryId: mem })).id;
    await edge('same-out', shared, near, sibling);
    await edge('far-out', shared, near, far);
    for (const ctx of [context(outsider), context()]) {
      await expectParity(near, ctx);
      expect((await onePage(near, 'outgoing', ctx, 200, 0)).total).toBe(1);
    }
  });

  it('an App key reading a public memory by name', async () => {
    const pub = await memory('pub', { organizationId: orgId, class: 'knowledge', visibility: 'PUBLIC' });
    const priv = await memory('priv', { class: 'private', userId: alice, ownerUserId: alice });
    const p = (await createDbNode(db, { loc: 'p', memoryId: pub })).id;
    const x = (await createDbNode(db, { loc: 'x', memoryId: priv })).id;
    const q = (await createDbNode(db, { loc: 'q', memoryId: pub })).id;
    await edge('public-end', pub, p, q);
    await edge('private-end', pub, p, x);
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'ep-app', urn: 'ep9342:app' } });
    const ctx = { workerCredential: null, db, roles: [], appId: app.id } as Context;
    await expectParity(p, ctx);
  });

  it('an appNodes row (App scope) and an inherited node: the page equals the old field on the same row', async () => {
    const agent = async (name: string, extendsAgentId?: string) => {
      const mem = await memory(name, { organizationId: orgId, class: 'system' });
      const row = await db.agent.create({ data: { organizationId: orgId, name, urn: `ep9342:${name}`, visibility: 'ORGANIZATION', systemMemoryId: mem, extendsAgentId } as never });
      return { id: row.id, mem };
    };
    const base = await agent('base');
    const one = await agent('one', base.id);
    const two = await agent('two');
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'ep app', urn: 'ep9342:ep-app' } });
    for (const x of [one, two]) await db.appAgent.create({ data: { appId: app.id, agentId: x.id } });
    // hadron-internal#129: the lens shows the Agents' definitions to App participants, so the reader is an App member.
    await db.appMember.create({ data: { appId: app.id, userId: member, role: 'member' } });
    const n1 = (await createDbNode(db, { loc: 'n1', memoryId: one.mem })).id;
    const n2 = (await createDbNode(db, { loc: 'n2', memoryId: two.mem })).id;
    const nb = (await createDbNode(db, { loc: 'nb', memoryId: base.mem })).id;
    await edge('in-scope', one.mem, n1, n2);
    await edge('to-base', one.mem, n1, nb);
    await edge('base-held', base.mem, nb, nb);
    const r = await run(`{ appNodes(appRef: "${app.id}", limit: 50) { id outgoingEdges { id } incomingEdges { id }
      outgoingEdgesPage(limit: 200) { items { id } total hasMore } incomingEdgesPage(limit: 200) { items { id } total hasMore } } }`, context(member));
    expect(r.errors).toBeUndefined();
    const rows = (r.data as any).appNodes as Array<any>;
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) {
      expect(row.outgoingEdgesPage.items.map((e: any) => e.id)).toEqual(row.outgoingEdges.map((e: any) => e.id));
      expect(row.outgoingEdgesPage.total).toBe(row.outgoingEdges.length);
      expect(row.incomingEdgesPage.items.map((e: any) => e.id)).toEqual(row.incomingEdges.map((e: any) => e.id));
      expect(row.incomingEdgesPage.total).toBe(row.incomingEdges.length);
    }
    // The base node reads through its child (an inherited node): the edge from the child's node is in its page.
    const baseRow = rows.find((x: any) => x.id === nb);
    expect(baseRow.incomingEdgesPage.total).toBeGreaterThan(0);
  });

  it('an inherited node read without its child answers an empty page with total 0', async () => {
    const base = await memory('base', { organizationId: orgId, class: 'system' });
    const baseAgent = await db.agent.create({ data: { organizationId: orgId, name: 'base', urn: 'ep9342:base', visibility: 'ORGANIZATION', systemMemoryId: base } as never });
    expect(baseAgent.id).toBeTruthy();
    const nb = (await createDbNode(db, { loc: 'nb', memoryId: base })).id;
    await edge('base-out', base, nb, nb);
    const fields = (resolvers.Node as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<unknown>>);
    const parent = { id: nb, memoryId: base, inheritedFrom: undefined };
    // A node stamped inherited but with no child to read through gets nothing.
    const stamped = { ...parent, inheritedFrom: { via: generateId() } };
    const page = await fields.outgoingEdgesPage!(stamped, {}, context(member));
    expect(page).toEqual({ items: [], total: 0, hasMore: false });
  });
});

describe('#9342 edge pages: a node a mutation returns, and nodeBatch', () => {
  it('a node returned by a mutation gives the same page as the same node read directly', async () => {
    for (let i = 0; i < 25; i++) await edge(`e${i}`, shared, near, sibling, `loc:${String(i).padStart(2, '0')}`);
    const direct = await onePage(near, 'outgoing', context(owner), 20, 5);
    const r = await run(`mutation { updateNodeData(nodeRef: "${near}", data: { k: 1 }) { outgoingEdgesPage(limit: 20, offset: 5) { items { id name } total hasMore } } }`, context(owner));
    expect(r.errors).toBeUndefined();
    expect((r.data as any).updateNodeData.outgoingEdgesPage).toEqual(direct);
  });

  it('nodeBatch: the rows on the pages count toward the 2000-edge budget and the totals do not', async () => {
    await db.edge.createMany({ data: Array.from({ length: BATCH_READ_MAX_EDGES + 50 }, (_, i) =>
      ({ id: generateId(), loc: `bulk:${String(i).padStart(5, '0')}`, name: `bulk-${i}`, memoryId: shared, sourceId: near, targetId: sibling })) as never });
    const counted = await run(`{ nodeBatch(refs: ["${near}"]) { nodes { outgoingEdgesPage(limit: 5) { total items { id } } } } }`, context(member));
    expect(counted.errors).toBeUndefined();
    expect((counted.data as any).nodeBatch.nodes[0].outgoingEdgesPage).toMatchObject({ total: BATCH_READ_MAX_EDGES + 50 });
    // Eleven pages of 200 rows ask for 2200 rows: today's refusal, not a short answer.
    const aliases = Array.from({ length: 11 }, (_, i) => `p${i}: outgoingEdgesPage(limit: 200, offset: ${i * 200}) { items { id } }`).join(' ');
    const over = await run(`{ nodeBatch(refs: ["${near}"]) { nodes { ${aliases} } } }`, context(member));
    expect(over.errors?.[0]?.extensions).toMatchObject({ code: 'BAD_USER_INPUT', limit: 'edges' });
  });
});

describe('#9342 edge pages: a bounded number of statements', () => {
  it('a page on N parents in one query is one count and one row read per parent and field, whatever the edge count', async () => {
    const nodes: string[] = [];
    for (let i = 0; i < 12; i++) nodes.push((await createDbNode(db, { loc: `n${i}`, memoryId: shared })).id);
    for (const n of nodes) await db.edge.createMany({ data: Array.from({ length: 30 }, (_, i) =>
      ({ id: generateId(), loc: `${n}:${i}`, name: `e${i}`, memoryId: shared, sourceId: n, targetId: sibling })) as never });
    const find = vi.spyOn(db.edge, 'findMany');
    const count = vi.spyOn(db.edge, 'count');
    try {
      const r = await run(`{ nodeBatch(refs: [${nodes.map((n) => `"${n}"`).join(',')}]) { nodes { outgoingEdgesPage(limit: 5) { total items { id } } } } }`, context(member));
      expect(r.errors).toBeUndefined();
      expect((r.data as any).nodeBatch.nodes.map((n: any) => n.outgoingEdgesPage.total)).toEqual(nodes.map(() => 30));
      expect(count.mock.calls.length).toBe(nodes.length);
      // The reads of the rows: one per parent, plus whatever the batch read itself issues for the nodes (no edge rows are loaded).
      expect(find.mock.calls.length).toBeLessThanOrEqual(nodes.length + 1);
    } finally { find.mockRestore(); count.mockRestore(); }
  });
});
