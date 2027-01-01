/**
 * hadron-server#6635 (cor:dmo:010:04): an edge whose own row is soft-deleted reads as not-found, so no GraphQL node read lists it, in either
 * direction. A LIVE edge whose far node is soft-deleted is a different case and stays listed, with that end null (cor:dmo:060:03).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { BATCH_READ_MAX_EDGES } from '../../../lib/batchRead.js';

const schema = buildSchema(typeDefs);
let orgId: string, member: string, mem: string, near: string, far: string;

async function run(source: string): Promise<any> {
  const r = await graphql({
    schema, source, contextValue: { db, userId: member, roles: [] } as unknown as Context,
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const resolver = fields?.[info.fieldName];
      return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
  expect((r.errors ?? []).map((e) => e.message).join()).toBe('');
  return r.data;
}

const edge = (name: string, sourceId: string, targetId: string, deleted = false) => db.edge.create({
  data: { id: generateId(), loc: `e:${name}`, name, memoryId: mem, sourceId, targetId, deletedAt: deleted ? new Date() : null } as never,
});
/** One live and one soft-deleted edge in each direction between `a` and `b`. */
async function edges(a: string, b: string, tag = '') {
  await edge(`live-out${tag}`, a, b);
  await edge(`live-in${tag}`, b, a);
  await edge(`dead-out${tag}`, a, b, true);
  await edge(`dead-in${tag}`, b, a, true);
}
type Row = { incomingEdges: Array<{ name: string }>; outgoingEdges: Array<{ name: string }> };
const names = (n: Row) => [n.incomingEdges.map((e) => e.name).sort(), n.outgoingEdges.map((e) => e.name).sort()];

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'sd6635', urn: 'sd6635' } })).id;
  member = (await db.user.create({ data: { id: generateId(), handle: 'sd6635-u', email: 'sd6635-u@example.test' } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: member, role: 'READER' } });
  mem = (await db.memory.create({
    data: { id: generateId(), name: 'm', urn: 'sd6635:m', class: 'knowledge', visibility: 'ORGANIZATION', organizationId: orgId, vectorIndexEnabled: false },
  })).id;
  near = (await createDbNode(db, { loc: 'near', memoryId: mem })).id;
  far = (await createDbNode(db, { loc: 'far', memoryId: mem })).id;
});

const LISTS = 'id incomingEdges { name source { id } } outgoingEdges { name target { id } }';
const SHAPES: Array<[string, (fields: string) => Promise<Row>]> = [
  ['node', async (f) => (await run(`{ node(ref: "${near}") { ${f} } }`)).node],
  ['nodeBatch', async (f) => (await run(`{ nodeBatch(refs: ["${near}"]) { nodes { ${f} } } }`)).nodeBatch.nodes[0]],
  ['findNodes', async (f) => (await run(`{ findNodes(filter: { memoryRefs: ["${mem}"] }) { hits { node { ${f} } } } }`))
    .findNodes.hits.map((h: any) => h.node).find((n: any) => n.id === near)],
];

describe.each(SHAPES)('#6635 %s', (_name, read) => {
  it.each([['without', LISTS], ['with', `edgeSetSeq ${LISTS}`]])('lists live edges only, %s edgeSetSeq', async (_marker, fields) => {
    await edges(near, far);
    expect(names(await read(fields))).toEqual([['live-in'], ['live-out']]);
  });

  it.each([['without', LISTS], ['with', `edgeSetSeq ${LISTS}`]])('keeps a live edge to a soft-deleted far node, that end null, %s edgeSetSeq', async (_marker, fields) => {
    await edges(near, far);
    await db.node.update({ where: { id: far }, data: { deletedAt: new Date() } });
    const n = await read(fields) as any;
    expect(names(n)).toEqual([['live-in'], ['live-out']]);
    expect([n.incomingEdges[0].source, n.outgoingEdges[0].target]).toEqual([null, null]);
  });
});

it('#6635 a nodeBatch spends none of its edge cap on soft-deleted edges', async () => {
  await edge('live-in', far, near);
  await db.edge.createMany({ data: Array.from({ length: BATCH_READ_MAX_EDGES + 1 }, (_, i) =>
    ({ id: generateId(), loc: `a:${i}`, name: `dead-${i}`, memoryId: mem, sourceId: far, targetId: near, deletedAt: new Date() })) as never });
  const n = (await run(`{ nodeBatch(refs: ["${near}"]) { nodes { ${LISTS} } } }`)).nodeBatch.nodes[0];
  expect(names(n)).toEqual([['live-in'], []]);
});

it('#6635 appNodes lists live edges only, on an own node and on an inherited one', async () => {
  const agent = async (name: string, extendsAgentId?: string) => {
    const m = (await db.memory.create({ data: { id: generateId(), name, urn: `sd6635:${name}`, class: 'system', organizationId: orgId, vectorIndexEnabled: false } })).id;
    const row = await db.agent.create({ data: { organizationId: orgId, name, urn: `sd6635:${name}`, visibility: 'ORGANIZATION', systemMemoryId: m, extendsAgentId } as never });
    return { id: row.id, node: (await createDbNode(db, { loc: `n-${name}`, memoryId: m })).id };
  };
  const base = await agent('base');
  const child = await agent('child', base.id);
  const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'sd6635 app', urn: 'sd6635:app' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: child.id } });
  // hadron-internal#129: the lens shows the Agents' definitions to App participants, so the reader is an App member.
  await db.appMember.create({ data: { appId: app.id, userId: member, role: 'member' } });
  await edges(child.node, near, '-own');
  await edges(base.node, near, '-base');
  // An own node lists an edge within the App's scope; `near` is outside it but readable by this member.
  const rows = (await run(`{ appNodes(appRef: "${app.id}", limit: 50) { ${LISTS} } }`)).appNodes as Array<Row & { id: string }>;
  expect(names(rows.find((n) => n.id === child.node)!)).toEqual([['live-in-own'], ['live-out-own']]);
  expect(names(rows.find((n) => n.id === base.node)!)).toEqual([['live-in-base'], ['live-out-base']]);
});

it.each(['MD', 'JSON'])('#6635 a %s node export carries no soft-deleted edge', async (format) => {
  await edges(near, far);
  const { data } = (await run(`{ nodeExport(ref: "${near}", format: ${format}) { data } }`)).nodeExport;
  expect(data).toContain('live-out');
  expect(data).not.toContain('dead-out');
});

it('#6635 a node export of a live edge to a soft-deleted far node, by role (hadron-internal#68)', async () => {
  await edges(near, far);
  await db.node.update({ where: { id: far }, data: { deletedAt: new Date() } });
  const exported = async () => (await run(`{ nodeExport(ref: "${near}", format: JSON) { data } }`)).nodeExport.data as string;
  const asReader = await exported();
  expect(asReader).not.toContain('live-out');
  expect(asReader).not.toContain('dead-out');
  await db.orgMember.updateMany({ where: { userId: member }, data: { role: 'OWNER' } });
  const asOwner = await exported();
  expect(asOwner).toContain('live-out');
  expect(asOwner).not.toContain('dead-out');
});
