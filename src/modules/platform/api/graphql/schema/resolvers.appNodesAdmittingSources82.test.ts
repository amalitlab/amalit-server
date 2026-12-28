/**
 * hadron-internal#82 item 5 (cor:dmo:050:17, cor:dmo:060:03; #2946, #6563): `ADMITTING_SOURCES` names the App scope sources whose memories an
 * `appNodes` row may list an edge into. AGENT_LINK is pinned by resolvers.appMemoryScope2190.test.ts; this file pins the other three as
 * admitting and ATTACHED as NOT admitting (#6563: an attached memory is read in its own right, so the node-edge listing is not widened for
 * it; a scope source gives no access, cor:dmo:060:22). INHERITED_BASE is not in the set either: a base is in scope through its child only.
 *
 * What kills a change to the set is the exact-set test below. The edge cases are positive controls on the surface the set feeds: an App
 * participant also reads these three memories through the ordinary per-memory gate (the App participant arm), so dropping one kind from the
 * set does not change what an edge lists today; the controls keep that listing from regressing, and the set test is the pin on the kinds.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { ADMITTING_SOURCES } from './resolvers.query.appNodes.js';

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

let orgId: string, appId: string, participant: string;
const mem: Record<string, string> = {};
const nodes: Record<string, string> = {};

const memory = (key: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: key, urn: `as82:${key}`, vectorIndexEnabled: false, ...data } as never }).then(async (m) => {
    mem[key] = m.id;
    nodes[key] = (await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: `n:${key}`, name: key, content: key } })).id;
  });
const edge = (name: string, memoryKey: string, from: string, to: string) =>
  db.edge.create({ data: { id: generateId(), loc: `e:${name}`, name, memoryId: mem[memoryKey]!, sourceId: nodes[from]!, targetId: nodes[to]! } as never });

/** The names of the outgoing edges the participant's `appNodes` row of `from` lists. */
async function listed(from: string): Promise<string[]> {
  const r = await run(`{ appNodes(appRef: "${appId}", limit: 50) { id outgoingEdges { name } } }`, { db, userId: participant, roles: ['READER'] } as Context);
  expect(r.errors).toBeUndefined();
  const row = (r.data as any).appNodes.find((n: any) => n.id === nodes[from]);
  expect(row, `the appNodes row of ${from}`).toBeDefined();
  return row.outgoingEdges.map((e: any) => e.name).sort();
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'as82', urn: 'as82' } })).id;
  participant = (await db.user.create({ data: { id: generateId(), handle: 'as82-participant', email: 'as82-p@example.test', roles: ['READER'] } })).id;
  appId = (await db.app.create({ data: { id: generateId(), name: 'as82app', urn: 'as82:app', organizationId: orgId } })).id;
  await db.appMember.create({ data: { appId, userId: participant, role: 'member' } });
  const sys = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: orgId, name: 'sys', urn: 'as82:sys', vectorIndexEnabled: false } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'Ag', urn: 'as82:ag', visibility: 'ORGANIZATION', systemMemoryId: sys.id } });
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  mem.sys = sys.id;
  nodes.sys = (await db.node.create({ data: { id: generateId(), memoryId: sys.id, loc: 'n:sys', name: 'sys', content: 'sys' } })).id; // AGENT_SYSTEM
  await memory('team', { organizationId: orgId, class: 'app', appId, sharedMemoryOfAgentId: agent.id }); // TEAM_SPACE
  await memory('tenant', { organizationId: orgId, class: 'app', appId }); // APP_MEMORY
});

describe('control: an App participant\'s appNodes row lists an edge into each of the three kinds', () => {
  it('an edge into an AGENT_SYSTEM memory is listed', async () => {
    await edge('to-sys', 'tenant', 'tenant', 'sys');
    expect(await listed('tenant')).toEqual(['to-sys']);
  });
  it('an edge into a TEAM_SPACE memory is listed', async () => {
    await edge('to-team', 'tenant', 'tenant', 'team');
    expect(await listed('tenant')).toEqual(['to-team']);
  });
  it('an edge into an APP_MEMORY memory is listed', async () => {
    await edge('to-tenant', 'team', 'team', 'tenant');
    expect(await listed('team')).toEqual(['to-tenant']);
  });
});

describe('ADMITTING_SOURCES: the set itself', () => {
  it('is exactly the four admitting kinds; ATTACHED and INHERITED_BASE are not in it', () => {
    expect([...ADMITTING_SOURCES].sort()).toEqual(['AGENT_LINK', 'AGENT_SYSTEM', 'APP_MEMORY', 'TEAM_SPACE']);
    expect(ADMITTING_SOURCES.has('ATTACHED')).toBe(false);
    expect(ADMITTING_SOURCES.has('INHERITED_BASE')).toBe(false);
  });
});
