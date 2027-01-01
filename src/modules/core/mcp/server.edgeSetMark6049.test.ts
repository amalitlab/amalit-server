/**
 * hadron-server#6049 (gate amended for removeEdge, chat #174715): MCP parity for the edge-set freshness marker. The three edge
 * tools return the marker their own transaction left (`Source edge set: N`), the node read carries it (`Edge set: N`), and the
 * inline edges of `amalit_update_node` advance it like every other writer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers } from '../../../composition/memoryOnly/resolvers.js';
import { createTestableMcpServer } from '../../../composition/memoryOnly/testable.js';
import { loadCurrentReadProjection, renderNodeReadProjection } from './readProjection.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

vi.mock('../lib/events/nodeWritten.js', async (orig) => ({
  ...(await orig<typeof import('../lib/events/nodeWritten.js')>()),
  publishNodeWritten: vi.fn().mockResolvedValue(undefined),
}));

let userId: string, memoryId: string, memoryUrn: string;
let source: { id: string; loc: string }, a: { id: string; loc: string }, b: { id: string; loc: string };
const auth = (): AuthContext => ({ workerCredential: null, userId, roles: [], clientId: `user:${userId}` });
const call = (tool: string, args: Record<string, unknown>) => createTestableMcpServer(auth()).callToolText(tool, args);
const urnOf = (loc: string) => `hrn:node:${memoryUrn}:${loc}`;
const markOf = async (id: string): Promise<number | null> =>
  (resolvers as any).Node.edgeSetSeq(await db.node.findUniqueOrThrow({ where: { id } }), {}, { db, userId, roles: [] });
const sourceLine = (text: string) => text.split('\n').find((l) => l.trim().startsWith('Source edge set:'))?.trim();

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Edge marks MCP', urn: 'edgemarks6049mcp.example' } });
  userId = (await db.user.create({ data: { handle: 'edgemarks6049-mcp', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryUrn = 'edgemarks6049mcp.example:marks';
  memoryId = (await db.memory.create({ data: { name: 'Marks', urn: memoryUrn, class: 'knowledge', organizationId: org.id } })).id;
  [source, a, b] = await Promise.all(['source', 'a', 'b'].map((loc) =>
    db.node.create({ data: { id: generateId(), memoryId, loc, name: loc }, select: { id: true, loc: true } })));
});

describe('#6049 MCP edge tools return the marker their transaction left', () => {
  it('amalit_create_edge', async () => {
    const out = await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: a.id, name: 'uses' });
    expect(sourceLine(out)).toBe('Source edge set: 1');
    expect(await markOf(source.id)).toBe(1);
  });

  it('amalit_update_edge', async () => {
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: a.id, name: 'uses' });
    const edge = await db.edge.findFirstOrThrow({ where: { sourceId: source.id } });
    const out = await call('amalit_update_edge', { edgeRef: edge.id, name: 'needs' });
    expect(sourceLine(out)).toBe('Source edge set: 2');
    expect(await markOf(source.id)).toBe(2);
  });

  it('amalit_delete_edge', async () => {
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: a.id, name: 'uses' });
    const edge = await db.edge.findFirstOrThrow({ where: { sourceId: source.id } });
    const out = await call('amalit_delete_edge', { edgeRef: edge.id });
    expect(out).toContain(`Edge deleted: ${edge.id}`);
    expect(sourceLine(out)).toBe('Source edge set: 2');
    expect(await markOf(source.id)).toBe(2);
  });

  it('control: a refused amalit_delete_edge carries no marker (green on main too)', async () => {
    const out = await call('amalit_delete_edge', { edgeRef: generateId() });
    expect(out).toContain('Edge not found');
    expect(sourceLine(out)).toBeUndefined();
  });

  it('amalit_update_node edges advance it, removal by omission included', async () => {
    await call('amalit_update_node', { urn: urnOf('source'), edges: [{ targetUrn: urnOf('a'), name: 'uses' }] });
    expect(await markOf(source.id)).toBe(1);
    await call('amalit_update_node', { urn: urnOf('source'), edges: [{ targetUrn: urnOf('b'), name: 'uses' }] });
    expect(await markOf(source.id)).toBe(2);
  });
});

describe('#6049 the MCP node read carries the marker', () => {
  it('omitted while no edge write is recorded, then the current value', async () => {
    const before = await call('amalit_get_node', { urn: urnOf('source') });
    expect(before).not.toMatch(/^Edge set:/m);
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: a.id, name: 'uses' });
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: b.id, name: 'uses' });
    const after = await call('amalit_get_node', { urn: urnOf('source') });
    expect(after).toMatch(/^Edge set: 2$/m);
  });
});

/**
 * BLIND F1 at b04267ed: the MCP node read's marker comes from the row's own snapshot, read before its edges. A save committed
 * after the row was loaded and before it is rendered must not show in `Edge set:` while `Related` lacks it.
 */
describe('#6049 the MCP node read never shows a marker newer than the edges it lists', () => {
  it('a save committed between the load and the render', async () => {
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: a.id, name: 'uses' });
    const row = await loadCurrentReadProjection(source.id, memoryId, auth());
    expect(row!.outgoingEdges).toHaveLength(1);
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: b.id, name: 'raced' });
    expect(await markOf(source.id)).toBe(2);
    const text = await renderNodeReadProjection(row!, 'content', { auth: auth() });
    expect(text).toMatch(/^Edge set: 1$/m);
  });

  it('control: the inherited-read guard still omits the line', async () => {
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: a.id, name: 'uses' });
    const row = await loadCurrentReadProjection(source.id, memoryId, auth());
    const inherited = { ...row!, inheritedFrom: { agentUrn: 'hrn:agent:edgemarks6049mcp.example:base', via: memoryId } };
    const text = await renderNodeReadProjection(inherited as never, 'content', { auth: auth() });
    expect(text).not.toMatch(/^Edge set:/m);
  });
});

/**
 * LOCAL F1 at ffb0c0fc (Joost): the outgoing list a node read shows hides an edge whose target is soft-deleted, and lists
 * only targets in the source's memory for the marker's scope. So a target's soft-delete, its restore and its move into or
 * out of the source's memory change the visible edge set, and must advance the source's marker (the gate's writers include
 * edges removed by node delete or move). A change to a target in another memory must not (acceptance 5).
 */
describe('#6049 a target leaving or rejoining the visible edge set advances the marker', () => {
  let otherUrn: string, otherId: string;
  const visibleTargets = async () =>
    (await loadCurrentReadProjection(source.id, memoryId, auth()))!.outgoingEdges.map((e) => e.target.id);
  beforeEach(async () => {
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'edgemarks6049mcp.example' } });
    otherUrn = 'edgemarks6049mcp.example:other';
    otherId = (await db.memory.create({ data: { name: 'Other', urn: otherUrn, class: 'knowledge', organizationId: org.id } })).id;
    await call('amalit_create_edge', { sourceUrn: source.id, targetUrn: a.id, name: 'uses' });
    expect(await markOf(source.id)).toBe(1);
  });

  it('the target soft-deleted, then restored', async () => {
    expect(await call('amalit_delete_node', { urn: urnOf('a') })).not.toContain('ERROR');
    expect(await visibleTargets()).toEqual([]);
    expect(await markOf(source.id)).toBe(2);
    expect(await call('amalit_restore_node', { nodeRef: a.id })).not.toMatch(/^\[/);
    expect(await visibleTargets()).toEqual([a.id]);
    expect(await markOf(source.id)).toBe(3);
  });

  it('the target moved out of the source memory, then back in', async () => {
    expect(await call('amalit_move_node', { urn: urnOf('a'), targetUrn: `hrn:node:${otherUrn}:a` })).not.toContain('ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).memoryId).toBe(otherId);
    expect(await markOf(source.id)).toBe(2);
    expect(await call('amalit_move_node', { urn: `hrn:node:${otherUrn}:a`, targetUrn: urnOf('a') })).not.toContain('ERROR');
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).memoryId).toBe(memoryId);
    expect(await markOf(source.id)).toBe(3);
  });

  it('control: a content edit of the target moves no marker', async () => {
    await call('amalit_update_node', { urn: urnOf('a'), content: 'edited' });
    expect(await markOf(source.id)).toBe(1);
  });

  it('control: a target in another memory soft-deleted or moved moves no marker (acceptance 5)', async () => {
    const far = await db.node.create({ data: { id: generateId(), memoryId: otherId, loc: 'far', name: 'far' } });
    await db.edge.create({ data: { id: generateId(), memoryId, loc: 'source:far', name: 'far', sourceId: source.id, targetId: far.id } });
    expect(await markOf(source.id)).toBe(1);
    await db.node.update({ where: { id: far.id }, data: { deletedAt: new Date() } });
    await db.node.update({ where: { id: far.id }, data: { deletedAt: null } });
    const third = (await db.memory.create({ data: { name: 'Third', urn: 'edgemarks6049mcp.example:third', class: 'knowledge', organizationId: (await db.memory.findUniqueOrThrow({ where: { id: otherId } })).organizationId } })).id;
    await db.node.update({ where: { id: far.id }, data: { memoryId: third } });
    expect(await markOf(source.id)).toBe(1);
  });
});
