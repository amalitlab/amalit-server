/**
 * hadron-server#721 slice 2 (cor:dmo:060:03): write-time normalization, the temporary shim. A writer that still supplies a bare
 * `next` / `next.*` name and no `type` gets `type = 'next'`; an EXPLICIT type always wins. The shim sets the type ONLY and never a
 * priority (ruling A on #721: the runner sorts priority, then name index, so deriving a priority would reorder). Removed in slice 4.
 * Doors: GraphQL createEdge / updateEdge / inline edge blocks, MCP hadron_create_edge / inline edges (`resolveEdgeRefs`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { addEdge, resolveEdgeRefs } from '../../modules/core/mcp/edgeWriters.js';
import { normalizeRoutingEdgeWrite } from '../../modules/core/lib/edgeType.js';
import { readEdgeSetMarks } from '../../modules/core/lib/edgeSetMark.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const M = resolvers.Mutation as any;
let userId: string, memoryId: string, a: any, b: any, c: any, d: any;
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['ADMIN'] });
const auth = () => ({ userId, roles: ['ADMIN'], clientId: null }) as any;
const row = (id: string) => db.edge.findUniqueOrThrow({ where: { id } });
const shape = async (id: string) => { const e = await row(id); return { name: e.name, type: e.type, priority: e.priority, loc: e.loc }; };

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Normalize', urn: 'edgenormalize721.example' } });
  userId = (await db.user.create({ data: { handle: 'edgenormalize721-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({ data: { name: 'N', urn: 'edgenormalize721.example:n', class: 'knowledge', organizationId: org.id } })).id;
  [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map((loc) => M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc } }, ctx())));
});

describe('#721 slice 2 the pure rule', () => {
  it('a bare routing name with no type gives next; an explicit type changes nothing; it never gives a priority', () => {
    expect(normalizeRoutingEdgeWrite({ name: 'next' })).toEqual({ type: 'next' });
    expect(normalizeRoutingEdgeWrite({ name: 'next.2.high-confidence' })).toEqual({ type: 'next' });
    expect(normalizeRoutingEdgeWrite({ name: 'next.a' })).toEqual({ type: 'next' });
    expect(normalizeRoutingEdgeWrite({ name: 'next.2', type: 'relation' })).toEqual({});
    expect(normalizeRoutingEdgeWrite({ name: 'next.2', type: 'mentions' })).toEqual({});
    for (const name of ['routes-to', 'nextish', 'next-step', 'Next', '', null, undefined]) expect(normalizeRoutingEdgeWrite({ name })).toEqual({});
  });
});

describe('#721 slice 2 GraphQL createEdge', () => {
  it('next and next.2.x normalize to type next with the priority as sent; a non-routing name stays relation', async () => {
    const plain = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'next' }, ctx());
    const idx = await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'next.2.high-confidence' }, ctx());
    const given = await M.createEdge(null, { sourceRef: a.id, targetRef: d.id, name: 'next.10', priority: 4 }, ctx());
    const other = await M.createEdge(null, { sourceRef: b.id, targetRef: c.id, name: 'routes-to' }, ctx());
    expect(await shape(plain.id)).toMatchObject({ name: 'next', type: 'next', priority: 0, loc: 'a:next:b' });
    expect(await shape(idx.id)).toMatchObject({ name: 'next.2.high-confidence', type: 'next', priority: 0 }); // no priority from the index
    expect(await shape(given.id)).toMatchObject({ type: 'next', priority: 4 });
    expect(await shape(other.id)).toMatchObject({ type: 'relation', priority: 0 });
  });

  it('an explicit type wins: relation or another type is stored as written', async () => {
    const rel = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'next.3', type: 'relation' }, ctx());
    const other = await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'next.4', type: ' depends_on ' }, ctx());
    expect(await shape(rel.id)).toMatchObject({ type: 'relation', priority: 0 });
    expect(await shape(other.id)).toMatchObject({ type: 'depends_on', priority: 0 });
  });

  it('a null type (an old client sending explicit nulls) is "not given" and normalizes', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'next.6', type: null, priority: null }, ctx());
    expect(await shape(e.id)).toMatchObject({ type: 'next', priority: 0 });
  });

  it('the loc is still derived from the name (a routing name keeps today\'s loc)', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'next.2.x' }, ctx());
    expect((await row(e.id)).loc).toBe('a:next.2.x:b');
  });

  it('a new next.2 does not reorder an existing bare next (the BLIND P2 of #7746)', async () => {
    await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'next' }, ctx());
    await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'next.2' }, ctx());
    expect((await db.edge.findMany({ where: { sourceId: a.id } })).map((e) => e.priority)).toEqual([0, 0]);
  });
});

describe('#721 slice 2 GraphQL updateEdge', () => {
  it('a rename to a routing name with no type normalizes and leaves the priority; a rename away keeps the type', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses' }, ctx());
    await M.updateEdge(null, { edgeRef: e.id, name: 'next.3' }, ctx());
    expect(await shape(e.id)).toMatchObject({ name: 'next.3', type: 'next', priority: 0 });
    const kept = await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'uses', priority: 7 }, ctx());
    await M.updateEdge(null, { edgeRef: kept.id, name: 'next.1' }, ctx());
    expect(await shape(kept.id)).toMatchObject({ type: 'next', priority: 7 });
    await M.updateEdge(null, { edgeRef: e.id, name: 'uses-again' }, ctx());
    expect(await shape(e.id)).toMatchObject({ name: 'uses-again', type: 'next', priority: 0 }); // the shim only ever adds
  });

  it('an update that does not mention the name does not normalize; an explicit type wins', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'next.5', type: 'relation' }, ctx());
    await M.updateEdge(null, { edgeRef: e.id, description: 'd' }, ctx());
    expect(await shape(e.id)).toMatchObject({ type: 'relation', priority: 0 });
    await M.updateEdge(null, { edgeRef: e.id, name: 'next.6', type: 'relation' }, ctx());
    expect(await shape(e.id)).toMatchObject({ name: 'next.6', type: 'relation', priority: 0 });
  });

  it('a name-only update to a routing name appends no revision to the source, gives type next and moves the edge-set marker once', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses' }, ctx());
    const revs = await db.nodeRevision.count({ where: { nodeId: a.id } });
    const marks = (await readEdgeSetMarks(db, [a.id])).get(a.id);
    await M.updateEdge(null, { edgeRef: e.id, name: 'next' }, ctx());
    expect(await db.nodeRevision.count({ where: { nodeId: a.id } })).toBe(revs);
    expect((await row(e.id)).type).toBe('next');
    expect((await readEdgeSetMarks(db, [a.id])).get(a.id)).toBe((marks ?? 0) + 1);
  });

  it('never replaces a stored explicit type (the BLIND P1 of #7746): a resent name, or a rename to a routing name, keeps it', async () => {
    const mentions = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'next.5', type: 'mentions' }, ctx());
    await M.updateEdge(null, { edgeRef: mentions.id, name: 'next.5', description: 'edited' }, ctx()); // an edit form resends every field
    expect(await shape(mentions.id)).toMatchObject({ name: 'next.5', type: 'mentions' });
    const dep = await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'uses', type: 'depends_on' }, ctx());
    await M.updateEdge(null, { edgeRef: dep.id, name: 'next.1' }, ctx());
    expect(await shape(dep.id)).toMatchObject({ name: 'next.1', type: 'depends_on' });
    const rel = await M.createEdge(null, { sourceRef: a.id, targetRef: d.id, name: 'next.9', type: 'relation' }, ctx());
    await M.updateEdge(null, { edgeRef: rel.id, name: 'next.9' }, ctx()); // the same name again: not a rename, nothing to add
    expect(await shape(rel.id)).toMatchObject({ name: 'next.9', type: 'relation' });
  });
});

describe('#721 slice 2 inline edge blocks', () => {
  it('a node write with edges [{name: next.2}] gives type next and no priority; an explicit type wins', async () => {
    await M.updateNode(null, { input: { ref: a.id, edges: [
      { targetRef: b.id, name: 'next.2' },
      { targetRef: c.id, name: 'next.9', type: 'relation' },
      { targetRef: d.id, name: 'cites' },
    ] } }, ctx());
    const edges = await db.edge.findMany({ where: { sourceId: a.id }, orderBy: { name: 'asc' } });
    expect(edges.map((e) => [e.name, e.type, e.priority])).toEqual([['cites', 'relation', 0], ['next.2', 'next', 0], ['next.9', 'relation', 0]]);
  });

  it('the MCP inline edge resolver (resolveEdgeRefs) carries the same normalization', async () => {
    const out = await resolveEdgeRefs([
      { targetId: b.id, name: 'next.2' },
      { targetId: c.id, name: 'next', type: ' mentions ' },
      { targetId: d.id, name: 'uses' },
    ], memoryId, auth());
    expect('resolved' in out).toBe(true);
    const r = (out as any).resolved;
    expect(r.map((e: any) => [e.name, e.type, e.priority])).toEqual([['next.2', 'next', undefined], ['next', 'mentions', undefined], ['uses', undefined, undefined]]);
  });
});

describe('#721 slice 2 MCP hadron_create_edge', () => {
  it('stores type next and no priority, and an identical replay is idempotent', async () => {
    const first = await addEdge({ sourceUrn: a.id, targetUrn: b.id, name: 'next.2.x', auth: auth() });
    expect('error' in first).toBe(false);
    const stored = await db.edge.findFirstOrThrow({ where: { sourceId: a.id } });
    expect(stored).toMatchObject({ type: 'next', priority: 0 });
    const replay = await addEdge({ sourceUrn: a.id, targetUrn: b.id, name: 'next.2.x', auth: auth() });
    expect('error' in replay).toBe(false);
    expect(await db.edge.count({ where: { sourceId: a.id } })).toBe(1);
  });

  it('an explicit type wins and a non-routing name is untouched', async () => {
    await addEdge({ sourceUrn: a.id, targetUrn: b.id, name: 'next.3', type: 'relation', auth: auth() });
    await addEdge({ sourceUrn: a.id, targetUrn: c.id, name: 'routes-to', auth: auth() });
    const edges = await db.edge.findMany({ where: { sourceId: a.id }, orderBy: { name: 'asc' } });
    expect(edges.map((e) => [e.name, e.type, e.priority])).toEqual([['next.3', 'relation', 0], ['routes-to', 'relation', 0]]);
  });
});
