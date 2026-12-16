/**
 * hadron-server#2946 (cor:dmo:060:03, QOD B): an edge listed on an `appNodes` / `appNodesPage` row resolves its far end where
 * that row's App scope admitted the far memory. `edge`, `edges` and `node` name no App and keep leaving such an edge out.
 * Real GraphQL execution, two Apps and two organizations.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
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
const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let orgId: string, otherOrgId: string, participant: string, orgReader: string, removed: string;
let app1: string, app2: string;
let memA: string, memB: string, memTeam: string, memOther: string, memBase: string;
let nodeA: string, nodeB: string, nodeOther: string, nodeBase: string, nodeGone: string;

const mk = (slug: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `e2946:${slug}`, vectorIndexEnabled: false, ...data } as never }).then((m) => m.id);
const node = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `content-${loc}`, ...extra } as never }).then((n) => n.id);
const edge = (name: string, memoryId: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), loc: `e:${name}`, name, memoryId, sourceId, targetId, createdBy: participant } as never });
const user = async (handle: string) => (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'] } })).id;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'e2946', urn: 'e2946' } })).id;
  otherOrgId = (await db.organization.create({ data: { id: generateId(), name: 'e2946-o', urn: 'e2946-o' } })).id;
  participant = await user('e2946-participant');
  orgReader = await user('e2946-orgreader');
  removed = await user('e2946-removed');
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: orgReader, role: 'READER' } });
  app1 = (await db.app.create({ data: { id: generateId(), name: 'App1', urn: 'e2946:app1', organizationId: orgId } })).id;
  app2 = (await db.app.create({ data: { id: generateId(), name: 'App2', urn: 'e2946:app2', organizationId: orgId } })).id;
  // App 1's scope admits its two app memories (a participant's audience); App 2's admits only its own.
  memA = await mk('a', { organizationId: orgId, class: 'app', appId: app1 });
  memB = await mk('b', { organizationId: orgId, class: 'app', appId: app1 });
  memTeam = await mk('team', { organizationId: orgId, class: 'app', appId: app2 });
  memOther = await mk('other', { organizationId: otherOrgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  memBase = await mk('base', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  await db.appMember.create({ data: { appId: app1, userId: participant, role: 'member' } });
  await db.appMember.create({ data: { appId: app2, userId: participant, role: 'member' } });
  nodeA = await node(memA, 'a');
  nodeB = await node(memB, 'b');
  nodeOther = await node(memOther, 'other');
  nodeBase = await node(memBase, 'base');
  nodeGone = await node(memB, 'gone', { deletedAt: new Date() });
  await edge('a-b', memA, nodeA, nodeB);
  await edge('a-other', memA, nodeA, nodeOther);
  await edge('a-base', memA, nodeA, nodeBase);
  await edge('a-gone', memA, nodeA, nodeGone);
});

const ROWS = (field: 'appNodes' | 'appNodesPage', app: string) => {
  const sel = `id loc outgoingEdges { name target { id content memory { id } } } incomingEdges { name source { id } }`;
  return field === 'appNodes'
    ? `{ appNodes(appRef: "${app}", limit: 50) { ${sel} } }`
    : `{ appNodesPage(appRef: "${app}", limit: 50) { items { ${sel} } } }`;
};
async function rows(field: 'appNodes' | 'appNodesPage', app: string, ctx: Context) {
  const r = await run(ROWS(field, app), ctx);
  expect(r.errors).toBeUndefined();
  const d = r.data as any;
  return (field === 'appNodes' ? d.appNodes : d.appNodesPage.items) as Array<any>;
}
const outOf = (all: any[], id: string) => Object.fromEntries(all.find((n) => n.id === id).outgoingEdges.map((e: any) => [e.name, e.target?.id ?? null]));

describe.each(['appNodes', 'appNodesPage'] as const)('#2946 %s', (field) => {
  it('pin 1: a far end in a memory the App admitted resolves, on outgoing and incoming edges', async () => {
    const all = await rows(field, app1, asUser(participant));
    expect(outOf(all, nodeA)['a-b']).toBe(nodeB);
    const b = all.find((n) => n.id === nodeB);
    expect(b.incomingEdges.map((e: any) => [e.name, e.source?.id])).toEqual([['a-b', nodeA]]);
  });

  it('pins 4/5: a memory outside the scope (other org, inherited base) lists no edge and resolves nothing', async () => {
    const all = await rows(field, app1, asUser(participant));
    const out = outOf(all, nodeA);
    expect(Object.keys(out).sort()).toEqual(['a-b', 'a-gone']);
    expect(JSON.stringify(all)).not.toContain('content-other');
    expect(JSON.stringify(all)).not.toContain('content-base');
  });

  it('pin 3: the admission stays with App 1\'s rows; edge, edges, node and App 2 gain nothing', async () => {
    const ctx = asUser(participant);
    const [a1, edgeRead] = await Promise.all([
      rows(field, app1, ctx),
      run(`{ edges(filter: { memoryId: "${memA}" }, limit: 50) { items { name target { id } } } node(ref: "${nodeA}") { outgoingEdges { name target { id } } } }`, ctx),
    ]);
    expect(outOf(a1, nodeA)['a-b']).toBe(nodeB);
    const text = JSON.stringify(edgeRead.data ?? null);
    expect(text).not.toContain(nodeB);
    const a2 = await rows(field, app2, ctx);
    expect(JSON.stringify(a2)).not.toContain(nodeB);
  });

  it('pin 4: an org reader who is no App participant gets no App row, so no far end from this path', async () => {
    const r = await run(ROWS(field, app1), asUser(orgReader));
    const d = r.data as any;
    const got = r.errors ? [] : (field === 'appNodes' ? d.appNodes : d.appNodesPage.items);
    for (const n of got) for (const e of n.outgoingEdges) if (e.name === 'a-other') expect(e.target).toBeNull();
    expect(JSON.stringify(got)).not.toContain('content-other');
  });

  it('pin 6: a removed App member admits nothing; a soft-deleted far node stays null', async () => {
    const all = await rows(field, app1, asUser(participant));
    expect(outOf(all, nodeA)['a-gone']).toBeNull();
    const r = await run(ROWS(field, app1), asUser(removed));
    const d = r.data as any;
    const got = r.errors ? [] : (field === 'appNodes' ? d.appNodes : d.appNodesPage.items);
    expect(JSON.stringify(got)).not.toContain(nodeB);
  });
});

describe.each(['appNodes', 'appNodesPage'] as const)('#2946 %s, an org reader and two installed Agents\' system memories', (field) => {
  let sys1: string, sys2: string, sysApp2: string, n1: string, n2: string, n3: string;
  beforeEach(async () => {
    const install = async (key: string, appId: string) => {
      const mem = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: key, urn: `e2946:${key}` } });
      const agentId = (await db.agent.create({ data: { organizationId: orgId, name: key, urn: `e2946:ag-${key}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id } })).id;
      await db.appAgent.create({ data: { appId, agentId } });
      return mem.id;
    };
    sys1 = await install('sys1', app1);
    sys2 = await install('sys2', app1);
    sysApp2 = await install('sys3', app2);
    n1 = await node(sys1, 's1');
    n2 = await node(sys2, 's2');
    n3 = await node(sysApp2, 's3');
    await edge('s1-s2', sys1, n1, n2);
    await edge('s1-s3', sys1, n1, n3);
  });

  it('pin 1/3: the far end in an admitted system memory resolves on App 1\'s rows only; App 2 and the plain reads do not gain it', async () => {
    const ctx = asUser(orgReader);
    const a1 = await rows(field, app1, ctx);
    expect(outOf(a1, n1)['s1-s2']).toBe(n2);
    const plain = await run(`{ node(ref: "${n1}") { outgoingEdges { name target { id } } } }`, ctx);
    expect(JSON.stringify(plain.data ?? null)).not.toContain(n2);
    const a2 = await rows(field, app2, ctx);
    expect(JSON.stringify(a2)).not.toContain(n2);
  });

  it('pin 4: an edge to another App\'s system memory resolves nothing on App 1\'s rows', async () => {
    const a1 = await rows(field, app1, asUser(orgReader));
    expect(JSON.stringify(a1)).not.toContain(n3);
  });
});
