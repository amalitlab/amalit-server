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

let orgId: string, otherOrgId: string, participant: string, orgReader: string, appReader: string, removed: string;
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
  // hadron-internal#129: an org READER who is also an App 1 member, the caller the system-memory pins below need. An org
  // READER outside the App no longer gets an installed Agent's definition from the lens at all.
  appReader = await user('e2946-appreader');
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: appReader, role: 'READER' } });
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
  await db.appMember.create({ data: { appId: app1, userId: appReader, role: 'member' } });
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

  it('pin 3: App 2\'s rows gain nothing from App 1\'s admission, in either order', async () => {
    const ctx = asUser(participant);
    const [a1, a2] = await Promise.all([rows(field, app1, ctx), rows(field, app2, ctx)]);
    expect(outOf(a1, nodeA)['a-b']).toBe(nodeB);
    expect(JSON.stringify(a2)).not.toContain(nodeB);
    expect(JSON.stringify(await rows(field, app2, ctx))).not.toContain(nodeB);
  });

  it('pin 4: an org reader who is no App participant gets no App row, so no far end from this path', async () => {
    const r = await run(ROWS(field, app1), asUser(orgReader));
    const d = r.data as any;
    const got = r.errors ? [] : (field === 'appNodes' ? d.appNodes : d.appNodesPage.items);
    // The org reader reads none of App 1's app memories, so the list is empty and no end resolves.
    expect(got).toHaveLength(0);
    expect(JSON.stringify(r)).not.toContain('content-other');
    expect(JSON.stringify(r)).not.toContain(nodeB);
  });

  it('pin 2: a far end resolves iff its memory is admitted by this App\'s scope or readable by the caller anyway', async () => {
    const ctx = asUser(participant);
    const all = await rows(field, app1, ctx);
    const admitted = new Set([memA, memB]);
    const farNodes: Record<string, [string, string]> = { 'a-b': [nodeB, memB], 'a-other': [nodeOther, memOther], 'a-base': [nodeBase, memBase] };
    for (const [name, [id, mem]] of Object.entries(farNodes)) {
      const direct = await run(`{ node(ref: "${id}") { id } }`, ctx);
      const readable = !direct.errors && (direct.data as any).node !== null;
      const listed = Object.prototype.hasOwnProperty.call(outOf(all, nodeA), name);
      if (listed) expect(outOf(all, nodeA)[name] !== null).toBe(admitted.has(mem) || readable);
      else expect(admitted.has(mem) || readable).toBe(false);
    }
    expect(outOf(all, nodeA)['a-b']).toBe(nodeB);
  });

  it('pin 6: a removed App member admits nothing; a soft-deleted far node stays null', async () => {
    const all = await rows(field, app1, asUser(participant));
    expect(outOf(all, nodeA)['a-gone']).toBeNull();
    // `removed` joined App 1 and was removed: the read is refused or empty, never a row with a far end.
    await db.appMember.create({ data: { appId: app1, userId: removed, role: 'member' } });
    expect((await rows(field, app1, asUser(removed))).length).toBeGreaterThan(0);
    await db.appMember.delete({ where: { appId_userId: { appId: app1, userId: removed } } });
    const r = await run(ROWS(field, app1), asUser(removed));
    const d = r.data as any;
    const got = r.errors ? [] : (field === 'appNodes' ? d.appNodes : d.appNodesPage.items);
    expect(got).toHaveLength(0);
    expect(JSON.stringify(r)).not.toContain(nodeB);
  });
});

describe.each(['appNodes', 'appNodesPage'] as const)('#2946 %s, an org reader who is an App 1 member and two installed Agents\' system memories', (field) => {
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
    const ctx = asUser(appReader);
    const a1 = await rows(field, app1, ctx);
    expect(outOf(a1, n1)['s1-s2']).toBe(n2);
    // The plain read answers exactly what it answers in a context that never read the App. (hadron-internal#129: an App
    // member reads both definitions in their own right, so the App read must add nothing, not hide the far end.)
    const PLAIN = `{ node(ref: "${n1}") { outgoingEdges { name target { id } } } }`;
    expect((await run(PLAIN, ctx)).data ?? null).toEqual((await run(PLAIN, asUser(appReader))).data ?? null);
    const a2 = await rows(field, app2, ctx);
    expect(JSON.stringify(a2)).not.toContain(n2);
  });

  it('pin 4: an edge to another App\'s system memory resolves nothing on App 1\'s rows', async () => {
    const a1 = await rows(field, app1, asUser(appReader));
    expect(JSON.stringify(a1)).not.toContain(n3);
  });

  it('pin 3 (cache): after an App read, a node the caller reads outside the App lists no edge into the admitted memory', async () => {
    const outside = await mk('know', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
    const nOut = await node(outside, 'out');
    const outEdge = await edge('out-s2', outside, nOut, n2);
    const inEdge = await db.edge.findFirstOrThrow({ where: { name: 's1-s2' } });
    const ctx = asUser(appReader);
    expect(outOf(await rows(field, app1, ctx), n1)['s1-s2']).toBe(n2);
    // After the App read, in the same context, each plain read answers what a context that never read the App answers.
    // (hadron-internal#129: an App member reads both definitions in their own right, so that answer may list the edge.)
    const AFTER = `{ node(ref: "${nOut}") { id outgoingEdges { name target { id } } } edges(filter: { memoryRef: "${outside}" }, limit: 50) { items { name target { id } } } }`;
    const after = await run(AFTER, ctx);
    expect(after.errors).toBeUndefined();
    expect((after.data as any).node.id).toBe(nOut);
    expect(after.data).toEqual((await run(AFTER, asUser(appReader))).data);
    // `edge(ref:)` names no App: it answers as a fresh context does, after the App read in the same context.
    for (const id of [outEdge.id, inEdge.id]) {
      const EDGE = `{ edge(ref: "${id}") { name target { id } } }`;
      const one = await run(EDGE, ctx);
      expect(one.errors).toBeUndefined();
      expect(one.data).toEqual((await run(EDGE, asUser(appReader))).data);
    }
  });

  it('pin 7: the far node\'s own edge lists and memory gain nothing', async () => {
    const extra = await node(sysApp2, 's3b');
    await edge('s2-s3b', sys2, n2, extra);
    const ctx = asUser(appReader);
    const sel = 'id outgoingEdges { name target { id memory { id } outgoingEdges { name target { id } } } }';
    const q = field === 'appNodes'
      ? `{ appNodes(appRef: "${app1}", limit: 50) { ${sel} } }`
      : `{ appNodesPage(appRef: "${app1}", limit: 50) { items { ${sel} } } }`;
    const res = await run(q, ctx);
    // The far node is a preloaded row: its own edge lists are not resolved through this edge (an error or empty), never listed.
    for (const e of res.errors ?? []) expect(e.message).toMatch(/non-nullable field Node\.(outgoing|incoming)Edges/);
    expect(JSON.stringify(res.data ?? null)).not.toContain(extra);
    const all = ((field === 'appNodes' ? (res.data as any)?.appNodes : (res.data as any)?.appNodesPage?.items) ?? []) as any[];
    const target = all.find((n) => n?.id === n1)?.outgoingEdges?.find((e: any) => e.name === 's1-s2')?.target;
    if (target) {
      const direct = await run(`{ memory(ref: "${sys2}") { id } }`, ctx);
      expect(target.memory?.id ?? null).toBe(((direct.data as any)?.memory?.id) ?? null);
    }
    const lean = field === 'appNodes'
      ? `{ appNodes(appRef: "${app1}", limit: 50) { id outgoingEdges { name target { id memory { id } } } } }`
      : `{ appNodesPage(appRef: "${app1}", limit: 50) { items { id outgoingEdges { name target { id memory { id } } } } } }`;
    const leanRes = await run(lean, ctx);
    expect(leanRes.errors).toBeUndefined();
    const leanAll = (field === 'appNodes' ? (leanRes.data as any).appNodes : (leanRes.data as any).appNodesPage.items) as any[];
    const far = leanAll.find((n) => n.id === n1).outgoingEdges.find((e: any) => e.name === 's1-s2').target;
    expect(far.id).toBe(n2);
    const directMem = await run(`{ memory(ref: "${sys2}") { id } }`, ctx);
    expect(far.memory?.id ?? null).toBe(((directMem.data as any)?.memory?.id) ?? null);
    // and the plain read of the far node, outside any App read, lists no edge of it into App 2's memory
    const plain = await run(`{ node(ref: "${n2}") { id outgoingEdges { name target { id } } } }`, ctx);
    expect(JSON.stringify(plain.data ?? null)).not.toContain(extra);
  });

  it('pin 5: a memory in scope only as an inherited base admits nothing', async () => {
    const baseSys = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: 'base', urn: 'e2946:basesys' } });
    const baseAgent = (await db.agent.create({ data: { organizationId: orgId, name: 'base', urn: 'e2946:ag-base', visibility: 'ORGANIZATION', systemMemoryId: baseSys.id } })).id;
    const childSys = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: 'child', urn: 'e2946:childsys' } });
    const childAgent = (await db.agent.create({ data: { organizationId: orgId, name: 'child', urn: 'e2946:ag-child', visibility: 'ORGANIZATION', systemMemoryId: childSys.id, extendsAgentId: baseAgent } })).id;
    await db.appAgent.create({ data: { appId: app1, agentId: childAgent } });
    const nChild = await node(childSys.id, 'child-node');
    const nBase = await node(baseSys.id, 'base-node', { content: 'BASE_SECRET_CONTENT' });
    await edge('child-base', childSys.id, nChild, nBase);
    const all = await rows(field, app1, asUser(appReader));
    const mine = all.find((n) => n.id === nChild);
    expect(mine).toBeDefined();
    expect(mine.outgoingEdges.map((e: any) => e.name)).not.toContain('child-base');
    expect(JSON.stringify(all)).not.toContain('BASE_SECRET_CONTENT');
  });
});
