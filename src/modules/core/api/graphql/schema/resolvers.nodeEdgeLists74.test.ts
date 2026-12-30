/**
 * hadron-internal#74 (cor:api:140:03, cor:acl:010:02): which edges `Node.incomingEdges` and `Node.outgoingEdges` list, through real
 * GraphQL execution. An edge is listed when the reader may read the memory that holds it and the memory of its far node.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { batchReadEdges, markAdmittedMemories, markBatchReadNodes } from './resolvers.nodeBatchEdges.js';
import { BATCH_READ_MAX_EDGES } from '../../../lib/batchRead.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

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

const FIELDS = 'id urn loc name description data createdAt createdByUser { handle }';
const single = (id: string) => `{ node(ref: "${id}") { id incomingEdges { ${FIELDS} source { id } } outgoingEdges { ${FIELDS} target { id } } } }`;
const batch = (id: string) => `{ nodeBatch(refs: ["${id}"]) { nodes { id incomingEdges { ${FIELDS} source { id } } outgoingEdges { ${FIELDS} target { id } } } } }`;
const context = (userId?: string, roles: Context['roles'] = []): Context => ({ db, userId, roles }) as Context;

type Listed = { incoming: string[]; outgoing: string[]; text: string };
async function list(nodeId: string, ctx: Context): Promise<Listed> {
  const r = await run(single(nodeId), ctx);
  expect(r.errors).toBeUndefined();
  const n = (r.data as any).node;
  return { incoming: n.incomingEdges.map((e: any) => e.name).sort(), outgoing: n.outgoingEdges.map((e: any) => e.name).sort(), text: JSON.stringify(r.data) };
}

let orgId: string, alice: string, member: string, owner: string, admin: string, outsider: string;
let shared: string, near: string, sibling: string;
const memory = (slug: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `el74:${slug}`, vectorIndexEnabled: false, ...data } as never }).then((m) => m.id);
const edge = (name: string, memoryId: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), loc: `far-loc:${name}`, name, memoryId, sourceId, targetId, description: 'FAR_DESCRIPTION', data: { note: 'FAR_DATA' }, createdBy: alice } as never });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'el74', urn: 'el74' } })).id;
  const user = async (handle: string, role?: 'READER' | 'OWNER', roles: string[] = []) => {
    const u = await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: roles as never } });
    if (role) await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: u.id, role } });
    return u.id;
  };
  alice = await user('el74-alice', 'READER');
  member = await user('el74-member', 'READER');
  owner = await user('el74-owner', 'OWNER');
  admin = await user('el74-admin', undefined, ['ADMIN']);
  outsider = await user('el74-outsider');
  shared = await memory('shared', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  near = (await createDbNode(db, { loc: 'near', memoryId: shared })).id;
  sibling = (await createDbNode(db, { loc: 'sibling', memoryId: shared })).id;
  await edge('same-in', shared, sibling, near);
  await edge('same-out', shared, near, sibling);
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

describe.each(SHAPES)('#74 a far node in a %s memory', (_shape, shape) => {
  let mem: string, far: string;
  beforeEach(async () => {
    mem = await memory('far-slug', shape());
    far = (await createDbNode(db, { loc: 'far-loc', memoryId: mem })).id;
    await edge('far-in', mem, far, near);
    await edge('far-out', shared, near, far);
  });

  it.each(READERS)('%s lists the same-memory edges only, in both directions', async (_reader, ctx) => {
    const got = await list(near, ctx());
    expect([got.incoming, got.outgoing]).toEqual([['same-in'], ['same-out']]);
    for (const text of ['far-slug', 'far-loc:far-in', 'far-loc:far-out', '"far-in"', '"far-out"']) expect(got.text).not.toContain(text);
  });

  it('a nodeBatch answers the same', async () => {
    const r = await run(batch(near), context(member));
    expect(r.errors).toBeUndefined();
    const n = (r.data as any).nodeBatch.nodes[0];
    expect([n.incomingEdges.map((e: any) => e.name), n.outgoingEdges.map((e: any) => e.name)]).toEqual([['same-in'], ['same-out']]);
  });

  it('a PUBLIC near node: an outsider and an anonymous reader list no far edge', async () => {
    await db.memory.update({ where: { id: shared }, data: { visibility: 'PUBLIC' } });
    for (const ctx of [context(outsider), context()]) {
      const got = await list(near, ctx);
      expect([got.incoming, got.outgoing]).toEqual([['same-in'], ['same-out']]);
    }
  });

  it('the memory\'s owner lists them all', async () => {
    const got = await list(near, context(alice));
    expect([got.incoming, got.outgoing]).toEqual([['far-in', 'same-in'], ['far-out', 'same-out']]);
  });

  it('a soft-deleted far node changes nothing', async () => {
    await db.node.update({ where: { id: far }, data: { deletedAt: new Date() } });
    const got = await list(near, context(member));
    expect([got.incoming, got.outgoing]).toEqual([['same-in'], ['same-out']]);
  });

  it('an edge it holds between two readable nodes is not listed', async () => {
    await edge('third', mem, sibling, near);
    expect((await list(near, context(member))).incoming).toEqual(['same-in']);
    expect((await list(sibling, context(member))).outgoing).toEqual(['same-in']);
    const r = await run(batch(near), context(member));
    expect((r.data as any).nodeBatch.nodes[0].incomingEdges.map((e: any) => e.name)).toEqual(['same-in']);
  });
});

describe('#74 readable memories', () => {
  it('a cross-memory edge between two memories the reader may read is listed in both directions', async () => {
    const other = await memory('other', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    const n = (await createDbNode(db, { loc: 'n', memoryId: other })).id;
    await edge('other-in', other, n, near);
    await edge('other-out', shared, near, n);
    for (const [, ctx] of READERS) {
      const got = await list(near, ctx());
      expect([got.incoming, got.outgoing]).toEqual([['other-in', 'same-in'], ['other-out', 'same-out']]);
    }
    const r = await run(batch(near), context(member));
    const n2 = (r.data as any).nodeBatch.nodes[0];
    expect([n2.incomingEdges.map((e: any) => e.name).sort(), n2.outgoingEdges.map((e: any) => e.name).sort()])
      .toEqual([['other-in', 'same-in'], ['other-out', 'same-out']]);
  });

  it('an edge a third readable memory holds between two nodes of this one is listed, batch too', async () => {
    const other = await memory('other', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    await edge('third-in', other, sibling, near);
    expect((await list(near, context(member))).incoming).toEqual(['same-in', 'third-in']);
    const r = await run(batch(near), context(member));
    expect((r.data as any).nodeBatch.nodes[0].incomingEdges.map((e: any) => e.name).sort()).toEqual(['same-in', 'third-in']);
  });
});

describe('#74 a capped read and an App scope', () => {
  it('a nodeBatch counts listed edges only', async () => {
    const mem = await memory('far-slug', { class: 'private', userId: alice, ownerUserId: alice });
    const far = (await createDbNode(db, { loc: 'far-loc', memoryId: mem })).id;
    await db.edge.createMany({ data: Array.from({ length: BATCH_READ_MAX_EDGES + 1 }, (_, i) =>
      ({ id: generateId(), loc: `far-loc:cap-${i}`, name: `cap-${i}`, memoryId: mem, sourceId: far, targetId: near })) as never });
    const r = await run(batch(near), context(member));
    expect(r.errors).toBeUndefined();
    expect((r.data as any).nodeBatch.nodes[0].incomingEdges.map((e: any) => e.name)).toEqual(['same-in']);
  });

  it('an unloaded far node that is soft-deleted is judged by its memory', async () => {
    const mem = await memory('far-slug', { class: 'private', userId: alice, ownerUserId: alice });
    const far = (await createDbNode(db, { loc: 'far-loc', memoryId: mem })).id;
    await edge('far-out', shared, near, far);
    await db.node.updateMany({ where: { id: { in: [far, sibling] } }, data: { deletedAt: new Date() } });
    const n = await db.node.findUniqueOrThrow({ where: { id: near }, include: { outgoingEdges: true } });
    expect(((await batchReadEdges(n as never, context(member), 'out')) as Array<{ name: string }>).map((e) => e.name)).toEqual(['same-out']);
  });

  it('a memory the read admitted is listed, and no other', async () => {
    const admitted = await memory('admitted', { class: 'private', userId: alice, ownerUserId: alice });
    const other = await memory('other-far', { class: 'private', userId: alice, ownerUserId: alice });
    const a = (await createDbNode(db, { loc: 'a', memoryId: admitted })).id;
    const o = (await createDbNode(db, { loc: 'o', memoryId: other })).id;
    await edge('admitted-out', shared, near, a);
    await edge('other-out', shared, near, o);
    const load = () => db.node.findUniqueOrThrow({ where: { id: near }, include: { outgoingEdges: { include: { target: true } } } });
    const names = async (n: object) => ((await batchReadEdges(n as never, context(member), 'out')) as Array<{ name: string }>).map((e) => e.name).sort();
    expect(await names(await load())).toEqual(['same-out']);
    const marked = await load();
    markAdmittedMemories([marked], new Set([admitted]));
    expect(await names(marked)).toEqual(['admitted-out', 'same-out']);
  });

  it('a far node that was not loaded with the edge is judged too', async () => {
    const mem = await memory('far-slug', { class: 'private', userId: alice, ownerUserId: alice });
    const far = (await createDbNode(db, { loc: 'far-loc', memoryId: mem })).id;
    await edge('far-out', shared, near, far);
    const n = await db.node.findUniqueOrThrow({ where: { id: near }, include: { outgoingEdges: true } });
    expect(((await batchReadEdges(n as never, context(member), 'out')) as Array<{ name: string }>).map((e) => e.name)).toEqual(['same-out']);
  });

  it('a node another gate returned keeps its same-memory edges', async () => {
    const n = await db.node.findUniqueOrThrow({ where: { id: near }, include: { outgoingEdges: { include: { target: true } } } });
    expect(((await batchReadEdges(n as never, context(outsider), 'out')) as Array<{ name: string }>).map((e) => e.name)).toEqual(['same-out']);
  });

  it('appNodes lists an edge between two memories of its App scope, and none to a base in scope through a child only', async () => {
    const agent = async (name: string, extendsAgentId?: string) => {
      const mem = await memory(name, { organizationId: orgId, class: 'system' });
      const row = await db.agent.create({ data: { organizationId: orgId, name, urn: `el74:${name}`, visibility: 'ORGANIZATION', systemMemoryId: mem, extendsAgentId } as never });
      return { id: row.id, mem };
    };
    const base = await agent('base');
    const one = await agent('one', base.id);
    const two = await agent('two');
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'el74 app', urn: 'el74:el74-app' } });
    for (const x of [one, two]) await db.appAgent.create({ data: { appId: app.id, agentId: x.id } });
    // hadron-internal#129: the lens shows the Agents' definitions to App participants, so the reader is an App member.
    await db.appMember.create({ data: { appId: app.id, userId: member, role: 'member' } });
    const n1 = (await createDbNode(db, { loc: 'n1', memoryId: one.mem })).id;
    const n2 = (await createDbNode(db, { loc: 'n2', memoryId: two.mem })).id;
    const nb = (await createDbNode(db, { loc: 'nb', memoryId: base.mem })).id;
    await edge('in-scope', one.mem, n1, n2);
    await edge('to-base', one.mem, n1, nb);
    const r = await run(`{ appNodes(appRef: "${app.id}", limit: 50) { id outgoingEdges { name } } }`, context(member));
    expect(r.errors).toBeUndefined();
    const row = (r.data as any).appNodes.find((n: any) => n.id === n1);
    expect(row.outgoingEdges.map((e: any) => e.name)).toEqual(['in-scope']);
    const page = await run(`{ appNodesPage(appRef: "${app.id}", limit: 50) { items { id outgoingEdges { name } } } }`, context(member));
    expect((page.data as any).appNodesPage.items.find((n: any) => n.id === n1).outgoingEdges.map((e: any) => e.name)).toEqual(['in-scope']);
    // The base's own row reads through its child (#1893): its edge to a node of that child is listed there.
    const inherited = await run(`{ appNodes(appRef: "${app.id}", limit: 50) { id incomingEdges { name } } appNodesPage(appRef: "${app.id}", limit: 50) { items { id incomingEdges { name } } } }`, context(member));
    for (const rows of [(inherited.data as any).appNodes, (inherited.data as any).appNodesPage.items]) {
      expect(rows.find((n: any) => n.id === nb).incomingEdges.map((e: any) => e.name)).toEqual(['to-base']);
    }
  });

  it('an inherited node lists no edge whose memory the reader may not read, in both directions', async () => {
    const base = await memory('base', { organizationId: orgId, class: 'system' });
    const child = await memory('child', { organizationId: orgId, class: 'system' });
    const baseAgent = await db.agent.create({ data: { organizationId: orgId, name: 'base', urn: 'el74:base', visibility: 'ORGANIZATION', systemMemoryId: base } as never });
    const childAgent = await db.agent.create({ data: { organizationId: orgId, name: 'child', urn: 'el74:child', visibility: 'ORGANIZATION', systemMemoryId: child, extendsAgentId: baseAgent.id } as never });
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'el74 app', urn: 'el74:el74-app' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: childAgent.id } });
    // hadron-internal#129: the lens shows the Agents' definitions to App participants, so both readers are App members.
    for (const userId of [member, alice]) await db.appMember.create({ data: { appId: app.id, userId, role: 'member' } });
    const nb = (await createDbNode(db, { loc: 'nb', memoryId: base })).id;
    const mem = await memory('far-slug', { class: 'private', userId: alice, ownerUserId: alice });
    await edge('held-out', mem, nb, near);
    await edge('held-in', mem, near, nb);
    await edge('base-out', base, nb, near);
    await edge('shared-in', shared, near, nb);
    const q = `{ appNodes(appRef: "${app.id}", limit: 50) { id outgoingEdges { name } incomingEdges { name } } }`;
    const names = async (ctx: Context) => {
      const r = await run(q, ctx);
      expect(r.errors).toBeUndefined();
      const n = (r.data as any).appNodes.find((x: any) => x.id === nb);
      return [n.outgoingEdges.map((e: any) => e.name).sort(), n.incomingEdges.map((e: any) => e.name).sort()];
    };
    expect(await names(context(member))).toEqual([['base-out'], ['shared-in']]);
    expect(await names(context(alice))).toEqual([['base-out', 'held-out'], ['held-in', 'shared-in']]);
  });
});


describe('#5292 bounded edge discovery', () => {
  it('uses the same number of edge queries as fanout grows', async () => {
    const ctx = context(member);
    const read = async () => {
      const p = { id: near, memoryId: shared };
      markBatchReadNodes([p]);
      await batchReadEdges(p, ctx, 'out');
    };
    const find = vi.spyOn(db.edge, 'findMany');
    const edgeGroup = vi.spyOn(db.edge, 'groupBy');
    const nodeGroup = vi.spyOn(db.node, 'groupBy');
    try {
      await read();
      const small = [find.mock.calls.length, edgeGroup.mock.calls.length, nodeGroup.mock.calls.length];
      await db.edge.createMany({ data: Array.from({ length: 1500 }, (_, i) =>
        ({ id: generateId(), loc: `count:${i}`, name: `count-${i}`, memoryId: shared, sourceId: near, targetId: sibling })) as never });
      find.mockClear(); edgeGroup.mockClear(); nodeGroup.mockClear();
      await read();
      expect([find.mock.calls.length, edgeGroup.mock.calls.length, nodeGroup.mock.calls.length]).toEqual(small);
      expect(small).toEqual([1, 0, 0]);
    } finally { find.mockRestore(); edgeGroup.mockRestore(); nodeGroup.mockRestore(); }
  });

  it('does not share one parent’s admitted memories with another', async () => {
    const admitted = await memory('bound-parent-only', { class: 'private', userId: alice, ownerUserId: alice });
    const target = (await createDbNode(db, { loc: 'target', memoryId: admitted })).id;
    await edge('only-first', shared, near, target);
    await edge('not-second', shared, sibling, target);
    const first = { id: near, memoryId: shared };
    const second = { id: sibling, memoryId: shared };
    markBatchReadNodes([first, second]);
    markAdmittedMemories([first], new Set([admitted]));
    const ctx = context(member);
    const names = async (parent: typeof first) => (await batchReadEdges(parent, ctx, 'out') as Array<{name: string}>).map(e => e.name);
    expect(await names(first)).toContain('only-first');
    expect(await names(second)).not.toContain('not-second');
  });

  it('keeps named public reach for a pure App key without admitting a private far memory', async () => {
    const pub = await memory('bound-public', { organizationId: orgId, class: 'knowledge', visibility: 'PUBLIC' });
    const priv = await memory('bound-private', { class: 'private', userId: alice, ownerUserId: alice });
    const p = (await createDbNode(db, { loc: 'p', memoryId: pub })).id;
    const x = (await createDbNode(db, { loc: 'x', memoryId: priv })).id;
    await edge('public-bound', shared, near, p);
    await edge('private-bound', shared, near, x);
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'bound-app', urn: 'el74:bound-app' } });
    const ctx = { workerCredential: null, db, roles: [], appId: app.id } as Context;
    const raw = await db.node.findUniqueOrThrow({ where: { id: near }, include: { outgoingEdges: { include: { target: true }, orderBy: [{loc: 'asc'}, {id: 'asc'}] } } });
    const expected = (await batchReadEdges(raw, ctx, 'out') as Array<{name: string}>).map(e => e.name);
    expect(expected).toEqual(['public-bound', 'same-out']);
    const parent = { id: near, memoryId: shared };
    markBatchReadNodes([parent]);
    const actual = (await batchReadEdges(parent, ctx, 'out') as Array<{name: string}>).map(e => e.name);
    expect(actual).toEqual(expected);
  });

  it('keeps the same ordered list with many concealed edges without per-node group discovery', async () => {
    const admitted = await memory('bound-admitted', { class: 'private', userId: alice, ownerUserId: alice });
    const hidden = await memory('bound-hidden', { class: 'private', userId: alice, ownerUserId: alice });
    const visible = await memory('bound-visible', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    const a = (await createDbNode(db, { loc: 'a', memoryId: admitted })).id;
    const h = (await createDbNode(db, { loc: 'h', memoryId: hidden })).id;
    const v = (await createDbNode(db, { loc: 'v', memoryId: visible })).id;
    await edge('admitted-bound', shared, near, a);
    await edge('visible-bound', shared, near, v);
    await db.edge.createMany({ data: Array.from({ length: BATCH_READ_MAX_EDGES + 1 }, (_, i) =>
      ({ id: generateId(), loc: `aaa-hidden:${i}`, name: `hidden-${i}`, memoryId: shared, sourceId: near, targetId: h })) as never });
    const raw = await db.node.findUniqueOrThrow({ where: { id: near }, include: { outgoingEdges: { include: { target: true }, orderBy: [{loc: 'asc'}, {id: 'asc'}] } } });
    markAdmittedMemories([raw], new Set([admitted]));
    const projection = (rows: Array<{id: string; loc: string; name: string | null; memoryId: string; sourceId: string; targetId: string}>) => JSON.stringify(rows.map(({id, loc, name, memoryId, sourceId, targetId}) => ({id, loc, name, memoryId, sourceId, targetId})));
    const expected = await batchReadEdges(raw, context(member), 'out') as Array<{id: string; loc: string; name: string | null; memoryId: string; sourceId: string; targetId: string}>;
    expect(expected).toHaveLength(3);
    const parent = { id: near, memoryId: shared };
    markAdmittedMemories([parent], new Set([admitted]));
    markBatchReadNodes([parent]);
    const edgeGroup = vi.spyOn(db.edge, 'groupBy');
    const nodeGroup = vi.spyOn(db.node, 'groupBy');
    try {
      const actual = await batchReadEdges(parent, context(member), 'out') as typeof expected;
      expect(projection(actual)).toBe(projection(expected));
      expect(edgeGroup).not.toHaveBeenCalled();
      expect(nodeGroup).not.toHaveBeenCalled();
    } finally { edgeGroup.mockRestore(); nodeGroup.mockRestore(); }
  });
});
