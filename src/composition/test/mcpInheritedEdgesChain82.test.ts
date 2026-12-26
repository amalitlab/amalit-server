/**
 * hadron-internal#82 item 2 (cor:dmo:050:14, Decided: whoever may read the child reads its inherited nodes through it, and an inherited node's
 * edges come through the child; only an endpoint or holder in a memory OUTSIDE the chain needs the reader's own access). A three-level chain,
 * base <- middle <- child, read by someone who may read the child only. The MCP node read and its link count show the edges GraphQL's
 * `Node.outgoingEdges` / `incomingEdges` show for the same reader.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { BATCH_READ_MAX_EDGES } from '../../modules/core/lib/batchRead.js';
import { generateId } from '../../shared/lib/id.js';

const N = (resolvers as any).Node;
const E = (resolvers as any).Edge;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let reader: string;
let base: Agent, middle: Agent, child: Agent;
let outside: { id: string; urn: string };
const ids: Record<string, string> = {};
type Agent = { id: string; mem: string; memUrn: string };

const gctx = (): Context => ({ workerCredential: null, db, userId: reader, roles: ['READER'] });
const mcp = (tool: string, params: Record<string, unknown>) =>
  createTestableMcpServer({ workerCredential: null, userId: reader, roles: ['READER'], clientId: `user:${reader}` }).callToolText(tool, params);
const baseUrn = (loc: string) => `hrn:node:${base.memUrn}:${loc}`;
const middleUrn = (loc: string) => `hrn:node:${middle.memUrn}:${loc}`;
const childUrn = (loc: string) => `hrn:node:${child.memUrn}:${loc}`;

async function agent(slug: string, baseId?: string): Promise<Agent> {
  const memUrn = `${org.urn}:${slug}-system`;
  const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: slug, urn: memUrn } });
  const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
  return { id: a.id, mem: mem.id, memUrn };
}
async function node(key: string, memoryId: string, loc: string, role?: string) {
  ids[key] = (await db.node.create({ data: { memoryId, loc, name: key, content: `${key} body`, role: role ?? null } })).id;
}
const edge = (from: string, to: string, name: string, memoryId: string) =>
  db.edge.create({ data: { memoryId, sourceId: ids[from]!, targetId: ids[to]!, name, loc: `e:${name}` } });

/** GraphQL's view of `release` read through the child: the names of its outgoing and incoming edges. */
async function graphqlNames(): Promise<{ out: string[]; in: string[] }> {
  const release = await Q.node({}, { ref: 'processes:release', memoryRef: child.mem }, gctx());
  const out = (await N.outgoingEdges(release, {}, gctx())).map((e: any) => e.name).sort();
  const inc = (await N.incomingEdges(release, {}, gctx())).map((e: any) => e.name).sort();
  return { out, in: inc };
}
void E;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Chain', urn: `chain82-${n}.example` }, select: { id: true, urn: true } });
  const otherOrg = await db.organization.create({ data: { name: 'Other', urn: `chain82-other-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `chain82-reader-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  base = await agent('base');
  middle = await agent('middle', base.id);
  child = await agent('child', middle.id);
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: child.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  outside = await db.memory.create({ data: { class: 'knowledge', organizationId: otherOrg.id, name: 'Closed', urn: `${otherOrg.urn}:closed`, visibility: 'ORGANIZATION' }, select: { id: true, urn: true } });

  await node('release', base.mem, 'processes:release', 'process.release');
  await node('midNote', middle.mem, 'notes:mid');
  await node('baseNote', base.mem, 'notes:base');
  await node('closedDoc', outside.id, 'docs:closed');
  await node('boot', base.mem, 'prompts:boot', 'boot-prompt');
});

describe('item 2: an edge held in the middle, between nodes in effect for the child', () => {
  it('incoming: the source lives in the middle (HELD in the middle and ENDPOINT in the middle)', async () => {
    await edge('midNote', 'release', 'from-middle', middle.mem);
    const gql = await graphqlNames();
    expect(gql.in).toEqual(['from-middle']); // the spec's answer, and GraphQL's
    const out = await mcp('amalit_get_node', { urn: childUrn('processes:release') });
    expect(out).toContain('Referenced by:');
    expect(out).toContain(middleUrn('notes:mid'));
  });

  it('outgoing: the target lives in the middle', async () => {
    await edge('release', 'midNote', 'to-middle', middle.mem);
    expect((await graphqlNames()).out).toEqual(['to-middle']);
    const out = await mcp('amalit_get_node', { urn: childUrn('processes:release') });
    expect(out).toContain('Related:');
    expect(out).toContain(middleUrn('notes:mid'));
  });

  it('held in the middle, both ends in the base', async () => {
    await edge('release', 'baseNote', 'held-mid', middle.mem);
    expect((await graphqlNames()).out).toEqual(['held-mid']);
    const out = await mcp('amalit_get_node', { urn: childUrn('processes:release') });
    expect(out).toContain(baseUrn('notes:base'));
  });
});

describe('the batch link cap counts what the read shows', () => {
  const batch = (refs: string[]) => createTestableMcpServer({ workerCredential: null, userId: reader, roles: ['READER'], clientId: `user:${reader}` })
    .callTool('amalit_get_nodes', { refs }) as Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
  const held = (count: number, memoryId: string) => db.edge.createMany({ data: Array.from({ length: count }, (_, i) =>
    ({ id: generateId(), loc: `cap:${i}`, name: `cap-${i}`, memoryId, sourceId: ids.release!, targetId: ids.baseNote! })) as never });

  it('links held in the middle are shown, so they count toward the cap: one over it refuses', async () => {
    await held(BATCH_READ_MAX_EDGES + 1, middle.mem);
    const refused = await batch([childUrn('processes:release')]);
    expect(refused.content.map((c) => c.text ?? '').join('')).toContain('exceeds the link cap');
  }, 60_000); // 2001 stored links: heavy under a loaded parallel run
});

describe('an endpoint the child overrides resolves to the child\'s node, never the base\'s', () => {
  it('an edge held in the middle to a base node the child overrides: GraphQL, the MCP read and the count hand over the child\'s node only', async () => {
    await db.node.create({ data: { memoryId: child.mem, loc: 'notes:base', name: 'override', content: 'o' } });
    await edge('release', 'baseNote', 'to-overridden', middle.mem);
    const release = await Q.node({}, { ref: 'processes:release', memoryRef: child.mem }, gctx());
    const targets = await Promise.all((await N.outgoingEdges(release, {}, gctx())).map((e: any) => E.target(e, {}, gctx())));
    expect(targets.map((t: any) => t.memoryId)).toEqual([child.mem]); // the child's node
    const out = await mcp('amalit_get_node', { urn: childUrn('processes:release') });
    expect(out).toContain(childUrn('notes:base'));
    expect(out).not.toContain(baseUrn('notes:base'));
  });
});

describe('still refused', () => {
  it('an endpoint not in effect for the child, a base boot prompt, and a holder or endpoint outside the chain the reader cannot read', async () => {
    await db.node.create({ data: { memoryId: child.mem, loc: 'notes:base', name: 'override', content: 'o' } }); // the child overrides notes:base
    await edge('release', 'boot', 'to-boot', middle.mem);
    await edge('release', 'closedDoc', 'to-closed', middle.mem);
    await edge('midNote', 'release', 'held-closed', outside.id);
    const gql = await graphqlNames();
    expect(gql.out).toEqual([]);
    expect(gql.in).toEqual([]);
    const out = await mcp('amalit_get_node', { urn: childUrn('processes:release') });
    for (const s of ['to-boot', 'to-closed', 'held-closed', 'prompts:boot', 'docs:closed']) expect(out).not.toContain(s);
  });
});
