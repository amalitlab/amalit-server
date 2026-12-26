/**
 * hadron-internal#224 / #229 (cor:api:140:03): every MCP caller of the node-ref resolver `resolveNodeRefForAuth` answers a node the
 * caller cannot read exactly as a missing one. The resolver returns a node in any memory (it conceals only an ambiguous historical
 * address), so each caller judges the node it gets under its own door's predicate. One describe per caller, by name:
 *
 *   - `amalit_get_node`, an old address (the moved-node fallback, literal then parent);
 *   - `amalit_get_node`, an old address under a memory read only through a `branch` grant (that memory's own moved-node lookup);
 *   - `amalit_get_nodes`, old addresses (the batch's moved-node fallback);
 *   - `amalit_create_edge`, its target;
 *   - `amalit_update_node`, an inline edge's target;
 *   - an event code's register entry (`resolveEventCodeEntryRef`), on `amalit_get_node` and `amalit_run_action`.
 *
 * Each is probed for a user and for an App key, by URN and, where the caller takes one, by id. A `#data` address is judged one
 * candidate at a time: a literal old address naming a node the caller cannot read is a miss, so the parent answers exactly as it
 * does when that address was never used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, rig } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 180_000 });

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

type Caller = 'user' | 'App key';
const CALLERS: Caller[] = ['user', 'App key'];

let me: string;
/** Per caller: a memory it reads whole (and, for the user, writes). */
const readable = {} as Record<Caller, { id: string; urn: string }>;
/** A memory neither caller reads, holding the node `secret`. */
let hidden: { id: string; urn: string; nodeId: string; nodeUrn: string };

const authOf = (c: Caller): AuthContext =>
  c === 'user' ? ({ workerCredential: null, userId: me, roles: ['READER'], clientId: `user:${me}` } as AuthContext) : keyAuth();
const call = (c: Caller, tool: string, args: Record<string, unknown>) => createTestableMcpServer(authOf(c)).callToolText(tool, args);
const mk = (memoryId: string, loc: string, content: string) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content } as never });
const alias = (urn: string, nodeId: string) =>
  db.urnAlias.create({ data: { id: generateId(), urn, entityType: 'NODE' as const, entityId: nodeId, reason: 'RENAME' as const } });
/** The caller-typed refs replaced by one placeholder, so two answers compare byte for byte. */
const norm = (text: string, ...refs: string[]) => refs.reduce((t, r) => t.replaceAll(r, 'REF'), text);

beforeEach(async () => {
  await seedBranchRig('nr224');
  const own = await db.organization.create({ data: { id: generateId(), name: 'nr224-me', urn: `nr224-me-${generateId().slice(-6)}` } });
  me = (await db.user.create({ data: { id: generateId(), handle: `nr224-${generateId().slice(-6)}`, roles: ['READER'] } as never })).id;
  await db.orgMember.create({ data: { organizationId: own.id, userId: me, role: 'OWNER' } });
  readable.user = await db.memory.create({ data: { id: generateId(), organizationId: own.id, urn: `${own.urn}:mine`, name: 'mine', class: 'knowledge' } });
  readable['App key'] = await alicesMemory();
  await activeGrant({ memory: readable['App key'].id });
  const other = await db.organization.create({ data: { id: generateId(), name: 'nr224-other', urn: `nr224-other-${generateId().slice(-6)}` } });
  const h = await db.memory.create({ data: { id: generateId(), organizationId: other.id, urn: `${other.urn}:h`, name: 'h', class: 'knowledge' } });
  const secret = await mk(h.id, 'secret', 'HIDDEN224');
  hidden = { id: h.id, urn: h.urn, nodeId: secret.id, nodeUrn: emitNodeUrnV2(h.urn, 'secret') };
});

describe('amalit_get_node, an old address (the moved-node fallback)', () => {
  it.each(CALLERS)('%s: an old address naming a node it cannot read answers as a never-used one; a readable one is served', async (c) => {
    const r = readable[c];
    await alias(`${r.urn}:was-h`, hidden.nodeId);
    const visible = await mk(r.id, 'now-p', 'VISIBLE224');
    await alias(`${r.urn}:was-p`, visible.id);
    const old = emitNodeUrnV2(r.urn, 'was-h');
    const never = emitNodeUrnV2(r.urn, 'never-used');
    const answer = await call(c, 'amalit_get_node', { urn: old });
    expect(answer).not.toContain('HIDDEN224');
    expect(norm(answer, old)).toBe(norm(await call(c, 'amalit_get_node', { urn: never }), never));
    expect(await call(c, 'amalit_get_node', { urn: emitNodeUrnV2(r.urn, 'was-p') })).toContain('VISIBLE224'); // control
  });

  it.each(CALLERS)('%s: a #data address whose literal old address names a node it cannot read reads its parent, as when that address was never used', async (c) => {
    const r = readable[c];
    const parent = await mk(r.id, 'now-parent', 'PARENT224');
    await alias(`${r.urn}:lit`, parent.id);
    const ref = `${emitNodeUrnV2(r.urn, 'lit')}#data`;
    const unused = await call(c, 'amalit_get_node', { urn: ref });
    expect(unused).toContain('PARENT224');
    await alias(`${r.urn}:lit#data`, hidden.nodeId);
    expect(await call(c, 'amalit_get_node', { urn: ref })).toBe(unused);
  });
  it('App key: a #data address whose literal old address names a node outside a branch it holds reads its parent, as when that address was never used', async () => {
    const r = readable['App key'];
    const y = await alicesMemory();
    await activeGrant({ memory: y.id, branch: 'docs' });
    const parent = await mk(r.id, 'now-parent', 'PARENT224');
    await alias(`${r.urn}:lit`, parent.id);
    const ref = `${emitNodeUrnV2(r.urn, 'lit')}#data`;
    const unused = await call('App key', 'amalit_get_node', { urn: ref });
    expect(unused).toContain('PARENT224');
    await alias(`${r.urn}:lit#data`, (await mk(y.id, 'other:secret', 'HIDDEN224')).id);
    expect(await call('App key', 'amalit_get_node', { urn: ref })).toBe(unused);
    const inside = await mk(y.id, 'docs:now', 'INSIDE224'); // control: one inside the branch is served by its old address
    await alias(`${r.urn}:was-in`, inside.id);
    expect(await call('App key', 'amalit_get_node', { urn: emitNodeUrnV2(r.urn, 'was-in') })).toContain('INSIDE224');
  });
});

describe('amalit_get_node, an old address under a memory read only through a branch grant', () => {
  // The branch-only memory's own moved-node lookup. A `branch` grant is held by an App, so this arm is reached by the App key only.
  it.each(['in a memory it cannot read', 'outside the branch'] as const)('App key: an old address naming a node %s answers as a never-used one; one inside the branch is served', async (where) => {
    const y = await alicesMemory();
    await activeGrant({ memory: y.id, branch: 'docs' });
    const target = where === 'outside the branch' ? (await mk(y.id, 'other:secret', 'HIDDEN224')).id : hidden.nodeId;
    await alias(`${y.urn}:docs:was-h`, target);
    const inside = await mk(y.id, 'docs:now', 'INSIDE224');
    await alias(`${y.urn}:docs:was-in`, inside.id);
    const old = emitNodeUrnV2(y.urn, 'docs:was-h');
    const never = emitNodeUrnV2(y.urn, 'docs:never-used');
    const answer = await call('App key', 'amalit_get_node', { urn: old });
    expect(answer).not.toContain('HIDDEN224');
    expect(norm(answer, old)).toBe(norm(await call('App key', 'amalit_get_node', { urn: never }), never));
    expect(await call('App key', 'amalit_get_node', { urn: emitNodeUrnV2(y.urn, 'docs:was-in') })).toContain('INSIDE224'); // control
  });
});

describe('amalit_get_nodes, old addresses (the batch\'s moved-node fallback)', () => {
  it.each(CALLERS)('%s: an old address naming a node it cannot read is unavailable, as a never-used one is; a readable one is returned', async (c) => {
    const r = readable[c];
    await alias(`${r.urn}:was-h`, hidden.nodeId);
    const visible = await mk(r.id, 'now-p', 'VISIBLE224');
    await alias(`${r.urn}:was-p`, visible.id);
    const old = emitNodeUrnV2(r.urn, 'was-h');
    const never = emitNodeUrnV2(r.urn, 'never-used');
    const answer = await call(c, 'amalit_get_nodes', { refs: [old] });
    expect(answer).not.toContain('HIDDEN224');
    expect(answer).toContain('1 unavailable');
    expect(norm(answer, old)).toBe(norm(await call(c, 'amalit_get_nodes', { refs: [never] }), never));
    expect(await call(c, 'amalit_get_nodes', { refs: [emitNodeUrnV2(r.urn, 'was-p')] })).toContain('VISIBLE224'); // control
  });

  it.each(CALLERS)('%s: a #data address whose literal old address names a node it cannot read reads its parent, as when that address was never used', async (c) => {
    const r = readable[c];
    const parent = await mk(r.id, 'now-parent', 'PARENT224');
    await alias(`${r.urn}:lit`, parent.id);
    const ref = `${emitNodeUrnV2(r.urn, 'lit')}#data`;
    const unused = await call(c, 'amalit_get_nodes', { refs: [ref] });
    expect(unused).toContain('PARENT224');
    await alias(`${r.urn}:lit#data`, hidden.nodeId);
    expect(await call(c, 'amalit_get_nodes', { refs: [ref] })).toBe(unused);
  });
});

/**
 * A source node the caller may write from, and the auth that writes it: the user's own memory; for the App key, the session memory
 * of a session the key is bound to (a pure App key writes no memory over MCP).
 */
async function writableSource(c: Caller): Promise<{ id: string; urn: string; memoryId: string; auth: AuthContext }> {
  if (c === 'user') {
    const src = await mk(readable.user.id, 'src', 'SRC224');
    return { id: src.id, urn: emitNodeUrnV2(readable.user.urn, 'src'), memoryId: readable.user.id, auth: authOf('user') };
  }
  const agent = await db.agent.create({ data: { id: generateId(), name: 'a224', urn: `${rig.org.urn}:a224`, organizationId: rig.org.id } as never });
  await db.appAgent.create({ data: { appId: rig.app.id, agentId: agent.id } });
  await db.agentSubscription.create({ data: { userId: rig.alice, agentId: agent.id, activatedAt: new Date() } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: rig.org.id, appId: rig.app.id, userMemoryOfAgentId: agent.id, urn: `${rig.org.urn}:s224`, name: 's224', class: 'app' } as never,
  });
  const session = await db.session.create({ data: { id: generateId(), appId: rig.app.id, agentId: agent.id, userId: rig.alice, memoryId: memory.id } as never });
  const src = await mk(memory.id, 'src', 'SRC224');
  return { id: src.id, urn: emitNodeUrnV2(memory.urn, 'src'), memoryId: memory.id, auth: { ...keyAuth(), sessionId: session.id } as AuthContext };
}

describe('amalit_create_edge, its target', () => {
  it.each(CALLERS)('%s: a target it cannot read, by URN and by id, gives the missing target\'s answer and writes no edge', async (c) => {
    const src = await writableSource(c);
    const create = (targetUrn: string) => createTestableMcpServer(src.auth).callToolText('amalit_create_edge', { sourceUrn: src.urn, targetUrn, name: 'relates_to' });
    const missingUrn = emitNodeUrnV2(hidden.urn, 'never-existed');
    const missingId = generateId();
    const missing = await create(missingUrn);
    expect(missing).toContain('Edge target not found');
    expect(norm(await create(hidden.nodeUrn), hidden.nodeUrn)).toBe(norm(missing, missingUrn));
    expect(norm(await create(hidden.nodeId), hidden.nodeId)).toBe(norm(await create(missingId), missingId));
    expect(await db.edge.count({ where: { sourceId: src.id, targetId: hidden.nodeId } })).toBe(0);
    const target = await mk(src.memoryId, 'tgt', 'TGT224'); // control: a readable target links
    await create(target.id);
    expect(await db.edge.count({ where: { sourceId: src.id, targetId: target.id } })).toBe(1);
  });
});

describe('amalit_update_node, an inline edge\'s target', () => {
  it.each(CALLERS)('%s: a target it cannot read, by URN and by id, gives the missing target\'s answer and writes no edge', async (c) => {
    const src = await writableSource(c);
    const update = (targetUrn: string) => createTestableMcpServer(src.auth).callToolText('amalit_update_node', { urn: src.urn, content: 'x224', edges: [{ targetUrn, name: 'relates_to' }] });
    const missingUrn = emitNodeUrnV2(hidden.urn, 'never-existed');
    const missingId = generateId();
    const missing = await update(missingUrn);
    expect(missing).toContain('Edge target not found');
    expect(norm(await update(hidden.nodeUrn), hidden.nodeUrn)).toBe(norm(missing, missingUrn));
    expect(norm(await update(hidden.nodeId), hidden.nodeId)).toBe(norm(await update(missingId), missingId));
    expect(await db.edge.count({ where: { sourceId: src.id, targetId: hidden.nodeId } })).toBe(0);
  });
});

describe('an event code\'s register entry (resolveEventCodeEntryRef)', () => {
  it.each(CALLERS)('%s: an old code whose entry now lives where it cannot read answers as a never-used code, on the read and the run tool', async (c) => {
    // The user manages the Agent and reads its system memory; the App key reads neither, so every code it names is refused alike.
    const ctx = { workerCredential: null, db, userId: me, roles: ['READER'] } as Context;
    const ownOrg = (await db.orgMember.findFirstOrThrow({ where: { userId: me } })).organizationId;
    const created = await M.createAgent({}, { orgRef: ownOrg, name: 'Reg Agent' }, ctx);
    const agent = await db.agent.findUniqueOrThrow({ where: { id: created.id } });
    const systemUrn = (await db.memory.findUniqueOrThrow({ where: { id: agent.systemMemoryId! } })).urn;
    await mk(agent.systemMemoryId!, 'register:live.code', '# live');
    await alias(`${systemUrn}:register:old.code`, hidden.nodeId);
    const urnOf = (code: string) => `hrn:eventcode:${agent.urn}:${code}`;
    for (const tool of ['amalit_get_node', 'amalit_run_action']) {
      const healed = await call(c, tool, { urn: urnOf('old.code') });
      expect(healed).not.toContain('HIDDEN224');
      expect(norm(healed, urnOf('old.code'))).toBe(norm(await call(c, tool, { urn: urnOf('never.used') }), urnOf('never.used')));
    }
    if (c === 'user') expect(await call(c, 'amalit_get_node', { urn: urnOf('live.code') })).toContain('# live'); // control
  });
});
