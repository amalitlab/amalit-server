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
 *
 * With the cut, the rest of the file holds the slot (`core/needs.ts`, `memoryInheritance`) to its contract: `platform`
 * fills it with its base-chain record; one module answers; the slot is optional and its stated default is "nothing is
 * inherited"; with that default the same doors answer the requested memories' own nodes and nothing of a base's; the
 * doors ask the filler on the read's own client and a fault it throws reaches the caller; a process that never loaded
 * the composition is refused.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { NeedsNotComposedError, NeedsSlotTakenError, uncomposeNeedsForTests, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { coreNeeds, NO_INHERITANCE, type InheritedEdgesAsk, type InheritedEdgesReader, type MemoryInheritance } from '../../modules/core/needs.js';
import { effectiveScope, inheritedEdges, inheritedNodeAtLoc, markInherited, retainEffective, stillInherited } from '../../modules/core/lib/memoryInheritance.js';
import { agentBaseInheritance } from '../../modules/platform/lib/agentBaseInheritance.js';
import * as platformInheritance from '../../modules/platform/lib/effectiveSystemMemory.js';
import { provideCoreNeeds } from '../hooks.js';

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

/**
 * `askDoors` makes about sixty reads, each through the whole resolver, and takes a few seconds on a loaded machine:
 * CI's first run of this file timed out at vitest's 5 s default, and the reads that were still going then showed up in
 * the next test's record of what was asked. A test that makes a few dozen plain reads, or one or two through the MCP
 * server, gets the smaller allowance.
 */
const ALL_DOORS_MS = 120_000;
const FEW_READS_MS = 30_000;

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
  const mcp = createTestableMcpServer({ workerCredential: null, userId: reader, roles: ['READER'], clientId: `user:${reader}` });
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
  out['MCP amalit_get_node: the child\'s URN for processes:release, its edges'] = await answer(async () => edgeLines(await mcp.callToolText('amalit_get_node', { urn: childUrn('processes:release') })));
  out['MCP amalit_get_node: the child\'s own notes:own, its edges'] = await answer(async () => edgeLines(await mcp.callToolText('amalit_get_node', { urn: childUrn('notes:own') })));
  // Any id left in an answer (a segment's memory, an edge line's node id) is written as its name in the table.
  let text = JSON.stringify(out);
  for (const [id, name] of label) text = text.split(id).join(`<${name}>`);
  return JSON.parse(text) as Record<string, unknown>;
}

describe('#6153 an Agent\'s inheritance at core\'s read doors: what each door answers', () => {
  it('findNodes, node, nodeBatch, memoryLocSegments and the MCP read answer every case as recorded', async () => {
    expect(await askDoors()).toEqual(RECORDED);
  }, ALL_DOORS_MS);
});

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/**
 * Put a record in the slot for one test, with every other slot filled as the composition fills it. The register lets
 * the provider that holds a slot provide again, so the stand-in goes in under the composition's name for it.
 */
function fillWith(record: MemoryInheritance): void {
  restore?.(); // a second stand-in in one test replaces the first; the fillers of the setup come back after the test
  restore = coreNeeds.clearForTests();
  provideCoreNeeds();
  coreNeeds.provide('memoryInheritance', 'platform', () => record);
}

describe('#6153 who answers what a memory inherits', () => {
  it('the composition names `platform` and its base-chain record, and fills the slot again after it was emptied', () => {
    expect(coreNeeds.providers().memoryInheritance).toEqual(['platform']);
    expect(coreNeeds.use('memoryInheritance')()).toBe(agentBaseInheritance);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().memoryInheritance).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().memoryInheritance).toEqual(['platform']);
    expect(coreNeeds.use('memoryInheritance')()).toBe(agentBaseInheritance);
  });

  it('is one module: a second module that provides is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('memoryInheritance', 'another', () => NO_INHERITANCE)).toThrow(NeedsSlotTakenError);
  });

  it('`platform`\'s record answers what its base-chain functions answer: the inherited node at a loc and nothing for an own node, the same scope, the same edges without bodies', async () => {
    for (const [memoryId, name] of [[backend.mem, 'child'], [engineer.mem, 'base'], [plain.id, 'plain']] as const) {
      for (const loc of LOCS) {
        const effective = await platformInheritance.findEffectiveNodeIdByLoc(db, memoryId, loc);
        const expected = effective?.inheritedFrom ? { id: effective.id, memoryId: effective.memoryId, inheritedFrom: effective.inheritedFrom } : null;
        expect({ [`${name} ${loc}`]: await agentBaseInheritance.inheritedNodeAtLoc(db, memoryId, loc) }).toEqual({ [`${name} ${loc}`]: expected });
      }
      // The excluded ids come from rows read without an order.
      const sorted = (scope: Awaited<ReturnType<typeof platformInheritance.effectiveScope>>) => ({ ...scope, excludeNodeIds: [...scope.excludeNodeIds].sort() });
      expect(sorted(await agentBaseInheritance.effectiveScope(db, [memoryId]))).toEqual(sorted(await platformInheritance.effectiveScope(db, [memoryId])));
    }
    // The child's scope gains the base's memory and leaves out what the base does not pass down or the child overrides.
    const childScope = await agentBaseInheritance.effectiveScope(db, [backend.mem]);
    expect(childScope.memoryIds).toEqual([backend.mem, engineer.mem]);
    expect([...childScope.excludeNodeIds].sort()).toEqual([ids.boot!, ids.engOpenPr!].sort());
    expect([...childScope.inheritedFrom.keys()]).toEqual([engineer.mem]);
    // Only the child inherits, and only where it holds no node of its own.
    expect((await agentBaseInheritance.inheritedNodeAtLoc(db, backend.mem, 'processes:release'))?.id).toBe(ids.release);
    expect(await agentBaseInheritance.inheritedNodeAtLoc(db, backend.mem, 'tasks:open-pr')).toBeNull();
    expect(await agentBaseInheritance.inheritedNodeAtLoc(db, backend.mem, 'prompts:boot')).toBeNull();
    const ask = { nodeId: ids.release!, via: backend.mem, direction: 'out' as const, canReadMemory: async () => true };
    const edges = await agentBaseInheritance.inheritedEdges(db, ask);
    expect(edges).toEqual(await platformInheritance.resolveInheritedEdges(db, { ...ask, endpointMetadataOnly: true }));
    expect(edges.length).toBeGreaterThan(0);
    for (const { endpoint } of edges) expect(Object.keys(endpoint).filter((k) => k !== 'inheritedFrom').sort()).toEqual(['deletedAt', 'id', 'loc', 'memoryId', 'name', 'role']);
  }, FEW_READS_MS);

  it('the doors ask the record on the read\'s client and serve what it answers; a fault it throws reaches the caller', async () => {
    const asked: string[] = [];
    const clients = new Set<unknown>();
    const logged = <K extends keyof MemoryInheritance>(member: K): MemoryInheritance[K] =>
      ((...args: unknown[]) => { asked.push(member); clients.add(args[0]); return (agentBaseInheritance[member] as (...a: unknown[]) => unknown)(...args); }) as MemoryInheritance[K];
    fillWith({ effectiveScope: logged('effectiveScope'), inheritedNodeAtLoc: logged('inheritedNodeAtLoc'), retainEffective: logged('retainEffective'), stillInherited: logged('stillInherited'), inheritedEdges: logged('inheritedEdges') });

    expect(seen(await Q.node!({}, { ref: 'processes:release', memoryRef: backend.mem }, ctx(reader)))).toMatchObject({ node: 'release', from: 'agent engineer' });
    expect(asked).toEqual(['inheritedNodeAtLoc', 'stillInherited']);
    asked.length = 0;
    // The child's own node: nothing is asked, `core` reads it itself.
    expect(seen(await Q.node!({}, { ref: 'notes:own', memoryRef: backend.mem }, ctx(reader)))).toEqual({ node: 'own' });
    expect(asked).toEqual([]);
    await Q.findNodes!({}, { filter: { memoryRefs: [backend.mem] } }, ctx(reader));
    expect(asked).toEqual(['effectiveScope', 'retainEffective']);
    asked.length = 0;
    await Q.findNodes!({}, { filter: { memoryRefs: [plain.id] } }, ctx(reader));
    expect(asked).toEqual(['effectiveScope']); // nothing widened the scope, so no row is re-checked
    expect([...clients]).toEqual([db]);

    // The read projection hands the record the read's own gate for the far ends of an inherited node's edges: the
    // reader's, who reads the plain memory and not the closed one. (A second check after it conceals the same ends.)
    let gate: ((memoryId: string) => Promise<boolean>) | null = null;
    fillWith({ ...agentBaseInheritance, inheritedEdges: (async (client: InheritedEdgesReader, ask: InheritedEdgesAsk) => { gate = ask.canReadMemory; return agentBaseInheritance.inheritedEdges(client, ask); }) as MemoryInheritance['inheritedEdges'] });
    await createTestableMcpServer({ workerCredential: null, userId: reader, roles: ['READER'], clientId: `user:${reader}` }).callToolText('amalit_get_node', { urn: childUrn('processes:release') });
    expect(gate).not.toBeNull();
    expect([await gate!(plain.id), await gate!(closed.id), await gate!(backend.mem), await gate!(engineer.mem)]).toEqual([true, false, true, false]);

    const fault = new TypeError('a fault, not an answer');
    fillWith({ ...agentBaseInheritance, effectiveScope: async () => { throw fault; }, inheritedNodeAtLoc: async () => { throw fault; } });
    await expect(Q.findNodes!({}, { filter: { memoryRefs: [backend.mem] } }, ctx(reader))).rejects.toBe(fault);
    await expect(Q.node!({}, { ref: 'processes:release', memoryRef: backend.mem }, ctx(reader))).rejects.toBe(fault);
    await expect(Q.memoryLocSegments!({}, { memoryRefs: [backend.mem], parentLoc: '' }, ctx(reader))).rejects.toBe(fault);
  }, FEW_READS_MS);
});

describe('#6153 with nothing filling the slot', () => {
  it('the server still starts, and the slot answers its stated default', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).not.toContain('core.memoryInheritance');
    expect(coreNeeds.use('memoryInheritance')()).toBe(NO_INHERITANCE);
  });

  it('the default inherits nothing: the scope is the memories as given, no loc resolves to a base, rows pass as they are, no row is still inherited, no edges', async () => {
    restore = coreNeeds.clearForTests();
    const requested = [backend.mem, plain.id];
    const scope = await effectiveScope(db, requested);
    expect(scope.memoryIds).toBe(requested);
    expect(scope).toEqual({ memoryIds: requested, excludeNodeIds: [], inheritedFrom: new Map(), roots: [] });
    expect(await inheritedNodeAtLoc(db, backend.mem, 'processes:release')).toBeNull();
    const rows = [{ id: ids.release!, memoryId: engineer.mem, role: 'process.release' }, { id: ids.own!, memoryId: backend.mem }];
    expect(await retainEffective(db, rows, scope)).toBe(rows);
    expect(rows.some((r) => 'inheritedFrom' in r)).toBe(false);
    expect(await stillInherited(db, { agentId: engineer.id, agentUrn: 'x', via: backend.mem }, { id: ids.release!, loc: 'processes:release' })).toBe(false);
    expect(await inheritedEdges(db, { nodeId: ids.release!, via: backend.mem, direction: 'out', canReadMemory: async () => true })).toEqual([]);
  });

  it('a process that did not load the composition is refused at the read', () => {
    restore = uncomposeNeedsForTests();
    expect(() => effectiveScope(db, [backend.mem])).toThrow(NeedsNotComposedError);
    expect(() => inheritedNodeAtLoc(db, backend.mem, 'processes:release')).toThrow(/core\.memoryInheritance/);
  });
});

describe('#6153 `markInherited` is core\'s own', () => {
  it('stamps the rows of an added memory, leaves the others and a row already stamped, and `platform` exports the same function', () => {
    expect(platformInheritance.markInherited).toBe(markInherited);
    const from = { agentId: 'a', agentUrn: 'u' };
    const earlier = { agentId: 'b', agentUrn: 'v', via: 'm0' };
    const rows: Array<{ memoryId: string; inheritedFrom?: unknown }> = [{ memoryId: 'base' }, { memoryId: 'own' }, { memoryId: 'base', inheritedFrom: earlier }];
    markInherited(rows, new Map([['base', from]]));
    expect(rows).toEqual([{ memoryId: 'base', inheritedFrom: from }, { memoryId: 'own' }, { memoryId: 'base', inheritedFrom: earlier }]);
    const untouched = [{ memoryId: 'base' }];
    markInherited(untouched, new Map());
    expect(untouched).toEqual([{ memoryId: 'base' }]);
  });
});

describe('#6153 a server composed without the Agent side', () => {
  const inherited = (v: unknown): boolean => JSON.stringify(v).includes('"from"');
  /** A recorded answer with everything a base passed down taken out: what a read of the memories' own nodes answers. */
  function ownOnly(key: string, recorded: any): unknown {
    if (key.startsWith('findNodes:')) return { ...recorded, hits: recorded.hits.filter((h: unknown) => !inherited(h)) };
    if (key.startsWith('node:')) return inherited(recorded) ? null : recorded;
    if (key.startsWith('nodeBatch:')) return { ...recorded, nodes: recorded.nodes.filter((n: unknown) => !inherited(n)) };
    if (key.startsWith('memoryLocSegments:')) return { ...recorded, items: recorded.items.filter((i: { memoryId: string }) => i.memoryId !== '<memory engineer>') };
    return recorded;
  }

  it('the same doors answer the requested memories\' own nodes, and nothing of a base\'s', async () => {
    fillWith(NO_INHERITANCE);
    const got = await askDoors();
    expect(JSON.stringify(Object.fromEntries(Object.entries(got).filter(([k]) => !k.startsWith('MCP'))))).not.toContain('"from"');
    for (const [key, recorded] of Object.entries(RECORDED)) {
      // The MCP tool selects its node in the composition, which this test leaves whole; its edges are in the next test.
      if (key.startsWith('MCP')) continue;
      const expected = ownOnly(key, recorded) as any;
      if (key === "nodeBatch: the child's URNs for every loc, by the reader") {
        // The explicit set: what the child does not hold itself is unavailable, in no promised order.
        expect((got[key] as any).nodes).toEqual([{ node: 'backOpenPr' }, { node: 'own' }]);
        expect([...(got[key] as any).unavailable].sort()).toEqual(['nowhere:at-all', 'processes:release', 'prompts:boot', 'prompts:boot-rule', 'tasks:ship'].map(childUrn).sort());
        continue;
      }
      expect({ [key]: got[key] }).toEqual({ [key]: expected });
    }
    // Spelled out for the cases a reader meets first.
    expect((got['findNodes: the child, by the reader'] as any).hits).toEqual([{ node: 'backOpenPr' }, { node: 'own' }]);
    expect(got["node: the bare loc processes:release in the child's memory, by the reader"]).toBeNull();
    expect(got["node: the child's URN for processes:release, by the reader"]).toBeNull();
    expect(got["node: the bare loc tasks:open-pr in the child's memory, by the reader"]).toEqual({ node: 'backOpenPr' });
    expect(got['findNodes: the base, by the manager']).toEqual(RECORDED['findNodes: the base, by the manager']);
    expect(got['findNodes: a memory no Agent holds, by the reader']).toEqual(RECORDED['findNodes: a memory no Agent holds, by the reader']);
  }, ALL_DOORS_MS);

  it('an inherited node, should one be handed to the read projection, shows no edges', async () => {
    fillWith(NO_INHERITANCE);
    const got = await askDoors();
    expect(got["MCP amalit_get_node: the child's URN for processes:release, its edges"]).toEqual({ related: null, referencedBy: null });
  }, ALL_DOORS_MS);
});
