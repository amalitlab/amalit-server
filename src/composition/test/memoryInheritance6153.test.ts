/**
 * #6153 — an Agent's inheritance from its base Agent at `core`'s read doors (cor:dmo:050:14): what each door answers
 * when it reads a derived Agent's system memory, a base's, and a memory no Agent holds.
 *
 * The golden file beside this one (`memoryInheritance6153.golden.json`) was recorded in the commit that added this
 * file, on the doors as they were when they called `platform/lib/effectiveSystemMemory.ts` directly: `findNodes`,
 * `node` (a bare loc in the child's memory, and the child's URN for a loc), `nodeBatch` (an explicit set and a
 * subtree), `memoryLocSegments`, and the MCP read of an inherited node, whose edges `core`'s read projection resolves
 * through the child. The table is the proof that the doors answer the same before and after `core` asks for the
 * inheritance through a slot.
 *
 * The world: `engineer` is the base Agent, `backend-engineer` extends it. The reader takes part in an App that
 * installs only `backend-engineer`, so every `engineer` node the reader sees came through the child. The manager is an
 * admin of the organization and reads both memories. In the table a node is named by its key below; `from` names the
 * base Agent an inherited node came from and `via` the child memory a single read came through.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

/** The answers as recorded before the cut: `memoryInheritance6153.golden.json`, beside this file. */
const RECORDED = JSON.parse(readFileSync(fileURLToPath(new URL('./memoryInheritance6153.golden.json', import.meta.url)), 'utf8')) as Record<string, unknown>;

const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

const ORG = 'inherit6153.example';
let reader: string;
let manager: string;
let engineer: { id: string; mem: string; memUrn: string };
let backend: { id: string; mem: string; memUrn: string };
let plain: { id: string; urn: string };
let closed: { id: string; urn: string };
/** key -> node id, and the names the table uses for ids. */
const ids: Record<string, string> = {};
const label = new Map<string, string>();

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as unknown as Context;
const childUrn = (loc: string) => `hrn:node:${backend.memUrn}:${loc}`;
const baseUrn = (loc: string) => `hrn:node:${engineer.memUrn}:${loc}`;

async function agent(slug: string, orgId: string, baseId?: string) {
  const memUrn = `${ORG}:${slug}-system`;
  const mem = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: slug, urn: memUrn } });
  const a = await db.agent.create({ data: { organizationId: orgId, name: slug, urn: `${ORG}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: baseId ?? null } });
  label.set(a.id, `agent ${slug}`);
  label.set(mem.id, `memory ${slug}`);
  return { id: a.id, mem: mem.id, memUrn };
}
async function node(key: string, memoryId: string, loc: string, data: { role?: string; nodeType?: string } = {}) {
  ids[key] = (await db.node.create({ data: { memoryId, loc, name: key, content: `${key} body`, role: data.role ?? null, ...(data.nodeType ? { nodeType: data.nodeType } : {}) } })).id;
  label.set(ids[key]!, key);
}
async function edge(from: string, to: string, name: string, memoryId: string) {
  await db.edge.create({ data: { memoryId, sourceId: ids[from]!, targetId: ids[to]!, name, loc: `e:${from}:${to}` } });
}

/** A served node as the table names it: its key, and the mark it carries when it is inherited. */
function seen(n: { id: string; inheritedFrom?: { agentId: string; agentUrn: string; via?: string } } | null | undefined): unknown {
  if (!n) return null;
  const f = n.inheritedFrom;
  return f ? { node: label.get(n.id) ?? 'UNKNOWN', from: label.get(f.agentId) ?? 'UNKNOWN', agentUrn: f.agentUrn, ...(f.via ? { via: label.get(f.via) ?? 'UNKNOWN' } : {}) } : { node: label.get(n.id) ?? 'UNKNOWN' };
}
const byNode = (rows: unknown[]) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
/** A refused or failed call, by its code and words. */
async function answer<T>(run: () => Promise<T>): Promise<T | { refused: string; message: string }> {
  try { return await run(); } catch (e) {
    const err = e as { extensions?: { code?: unknown }; name: string; message: string };
    return { refused: String(err.extensions?.code ?? err.name), message: err.message.split(ids.release ?? '\0').join('<release>') };
  }
}

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Inherit', urn: ORG }, select: { id: true } });
  const otherOrg = await db.organization.create({ data: { name: 'Other', urn: `other.${ORG}` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: 'inherit-reader', roles: ['READER'] } })).id;
  manager = (await db.user.create({ data: { handle: 'inherit-manager', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager, role: 'ADMIN' } });
  engineer = await agent('engineer', org.id);
  backend = await agent('backend-engineer', org.id, engineer.id);
  const app = await db.app.create({ data: { name: 'App', urn: `${ORG}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: backend.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  plain = await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'Plain', urn: `${ORG}:plain`, visibility: 'PUBLIC' }, select: { id: true, urn: true } });
  closed = await db.memory.create({ data: { class: 'knowledge', organizationId: otherOrg.id, name: 'Closed', urn: `${otherOrg.urn}:closed`, visibility: 'ORGANIZATION' }, select: { id: true, urn: true } });
  label.set(plain.id, 'memory plain');
  label.set(closed.id, 'memory closed');

  await node('release', engineer.mem, 'processes:release', { role: 'process.release' });
  await node('engOpenPr', engineer.mem, 'tasks:open-pr');
  await node('ship', engineer.mem, 'tasks:ship');
  await node('boot', engineer.mem, 'prompts:boot', { role: 'boot-prompt' });
  await node('bootRule', engineer.mem, 'prompts:boot-rule', { role: 'prompt.boot.rule' });
  await node('backOpenPr', backend.mem, 'tasks:open-pr');
  await node('own', backend.mem, 'notes:own');
  await node('plainDoc', plain.id, 'docs:plain');
  await node('plainOther', plain.id, 'tasks:ship');
  await node('closedDoc', closed.id, 'docs:closed');

  await edge('release', 'engOpenPr', 'stage 1', engineer.mem); // an overridden endpoint: the child's node
  await edge('release', 'ship', 'stage 2', engineer.mem); // an inherited endpoint
  await edge('release', 'boot', 'boots', engineer.mem); // a base boot prompt: dropped
  await edge('release', 'plainDoc', 'cites', engineer.mem); // outside the chain, readable
  await edge('release', 'closedDoc', 'cites-closed', engineer.mem); // outside the chain, unreadable: dropped
  await edge('ship', 'release', 'part of', engineer.mem);
  await edge('engOpenPr', 'release', 'part of', engineer.mem);
  await edge('boot', 'release', 'mentions', engineer.mem);
  await edge('own', 'release', 'uses', backend.mem);
});
afterAll(async () => { await cleanDb(db); });

const LOCS = ['processes:release', 'tasks:open-pr', 'tasks:ship', 'prompts:boot', 'prompts:boot-rule', 'notes:own', 'nowhere:at-all'];

/** What every door answers. */
async function askDoors(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const find = async (userId: string, args: Record<string, unknown>) =>
    answer(async () => { const r = await Q.findNodes!({}, args, ctx(userId)); return { total: r.total, hits: byNode(r.hits.map((h: any) => seen(h.node))) }; });

  out['findNodes: the child, by the reader'] = await find(reader, { filter: { memoryRefs: [backend.mem] } });
  out['findNodes: the child, a keyword query, by the reader'] = await find(reader, { filter: { memoryRefs: [backend.mem] }, query: 'release OR engOpenPr OR backOpenPr OR boot' });
  out['findNodes: the child under a loc prefix, by the reader'] = await find(reader, { filter: { memoryRefs: [backend.mem], locPrefix: 'tasks:' } });
  out['findNodes: the base, by the reader'] = await find(reader, { filter: { memoryRefs: [engineer.mem] } });
  out['findNodes: the child and the base, by the manager'] = await find(manager, { filter: { memoryRefs: [backend.mem, engineer.mem] } });
  out['findNodes: the base, by the manager'] = await find(manager, { filter: { memoryRefs: [engineer.mem] } });
  out['findNodes: a memory no Agent holds, by the reader'] = await find(reader, { filter: { memoryRefs: [plain.id] } });
  out['findNodes: the child and the plain memory, by the reader'] = await find(reader, { filter: { memoryRefs: [backend.mem, plain.id] } });

  const one = async (userId: string, args: Record<string, unknown>) => answer(async () => seen(await Q.node!({}, args, ctx(userId))));
  for (const loc of LOCS) {
    out[`node: the bare loc ${loc} in the child's memory, by the reader`] = await one(reader, { ref: loc, memoryRef: backend.mem });
    out[`node: the child's URN for ${loc}, by the reader`] = await one(reader, { ref: childUrn(loc) });
    out[`node: the base's URN for ${loc}, by the reader`] = await one(reader, { ref: baseUrn(loc) });
    out[`node: the bare loc ${loc} in the base's memory, by the manager`] = await one(manager, { ref: loc, memoryRef: engineer.mem });
    out[`node: the bare loc ${loc} in the plain memory, by the reader`] = await one(reader, { ref: loc, memoryRef: plain.id });
  }

  const batch = async (userId: string, args: Record<string, unknown>) =>
    answer(async () => {
      const r = await Q.nodeBatch!({}, args, ctx(userId));
      const urnOrLabel = (v: string) => label.get(v) ?? v;
      return { nodes: r.nodes.map(seen), unavailable: r.unavailable.map(urnOrLabel), omitted: r.omitted.map(urnOrLabel), truncated: r.truncated };
    });
  out['nodeBatch: the child\'s URNs for every loc, by the reader'] = await batch(reader, { refs: LOCS.map(childUrn) });
  out['nodeBatch: the base\'s URNs for every loc, by the reader'] = await batch(reader, { refs: LOCS.map(baseUrn) });
  out['nodeBatch: node ids of the base and the child, by the reader'] = await batch(reader, { refs: [ids.release!, ids.backOpenPr!, ids.engOpenPr!] });
  out['nodeBatch: the child\'s subtree tasks:, by the reader'] = await batch(reader, { memory: backend.mem, locPrefix: 'tasks:' });
  out['nodeBatch: the child\'s subtree prompts:, by the reader'] = await batch(reader, { memory: backend.mem, locPrefix: 'prompts:' });
  out['nodeBatch: the child\'s subtree processes:, by the reader'] = await batch(reader, { memory: backend.mem, locPrefix: 'processes:' });
  out['nodeBatch: the plain memory\'s subtree tasks:, by the reader'] = await batch(reader, { memory: plain.id, locPrefix: 'tasks:' });

  const segments = async (userId: string, args: Record<string, unknown>) =>
    answer(async () => { const r = await Q.memoryLocSegments!({}, args, ctx(userId)); return { items: r.items, hasMore: r.hasMore }; });
  out['memoryLocSegments: the child at the top, by the reader'] = await segments(reader, { memoryRefs: [backend.mem], parentLoc: '' });
  out['memoryLocSegments: the child under tasks, by the reader'] = await segments(reader, { memoryRefs: [backend.mem], parentLoc: 'tasks' });
  out['memoryLocSegments: the child under prompts, by the reader'] = await segments(reader, { memoryRefs: [backend.mem], parentLoc: 'prompts' });
  out['memoryLocSegments: the plain memory at the top, by the reader'] = await segments(reader, { memoryRefs: [plain.id], parentLoc: '' });

  // The MCP read of an inherited node: `core`'s read projection resolves its edges through the child. Recorded: the
  // two edge sections, line by line (they name each edge and the address of its other end).
  const mcp = createTestableMcpServer({ userId: reader, roles: ['READER'], clientId: `user:${reader}` });
  const edgeLines = (text: string) => {
    const lines = text.split('\n');
    const section = (head: string) => {
      const i = lines.findIndex((l) => l.startsWith(head));
      if (i < 0) return null;
      const body: string[] = [];
      for (let j = i + 1; j < lines.length && /^\s*-\s/.test(lines[j]!); j++) body.push(lines[j]!.trim());
      return { head: lines[i]!.trim(), lines: body.sort() };
    };
    return { related: section('Related:'), referencedBy: section('Referenced by:') };
  };
  out['MCP hadron_get_node: the child\'s URN for processes:release, its edges'] = await answer(async () => edgeLines(await mcp.callToolText('hadron_get_node', { urn: childUrn('processes:release') })));
  out['MCP hadron_get_node: the child\'s own notes:own, its edges'] = await answer(async () => edgeLines(await mcp.callToolText('hadron_get_node', { urn: childUrn('notes:own') })));
  // Any id left in an answer (a segment's memory, an edge line's node id) is written as its name in the table.
  let text = JSON.stringify(out);
  for (const [id, name] of label) text = text.split(id).join(`<${name}>`);
  return JSON.parse(text) as Record<string, unknown>;
}

describe('#6153 an Agent\'s inheritance at core\'s read doors: what each door answers', () => {
  it('findNodes, node, nodeBatch, memoryLocSegments and the MCP read answer every case as recorded', async () => {
    expect(await askDoors()).toEqual(RECORDED);
  });
});
