/**
 * hadron-server#721 slice 1 (cor:dmo:060:03): `Edge.type`, additive. A free string, default `relation`, trimmed and never
 * empty; nothing routes on it yet. Pins 2 (default and omitted), 3 (label-less identity), 4 (authored loc), 5 (carry) and
 * 7 / 8 (a type change appends no revision and moves the edge-set marker).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { cloneMemoryGraphInTx } from '../../modules/core/controller/operations/cloneMemory.js';
import { addEdge } from '../../modules/core/mcp/edgeWriters.js';
import { archiveTombstone, archivedTombstoneLoc, discoverArchivePlan } from '../../modules/core/lib/tombstoneArchive.js';
import { deriveEdgeLoc, rekeyDerivedEdgeLoc } from '../../modules/core/lib/edgeLoc.js';
import { pendingEdgeStableTargetKey, promotePendingEdgeForTarget } from '../../modules/core/lib/pendingEdgePromotion.js';
import { generateId } from '../../shared/lib/id.js';
import { buildEdgeFrontmatter } from '../../modules/core/lib/nodeFrontmatterBuilders.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const M = resolvers.Mutation as any;
const R = resolvers as any;
let userId: string, orgId: string, memoryId: string, a: any, b: any, c: any;
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['ADMIN'] });
const row = (id: string) => db.edge.findUniqueOrThrow({ where: { id } });
const revisions = (nodeId: string) => db.nodeRevision.count({ where: { nodeId } });
const mark = async (node: { id: string }) => R.Node.edgeSetSeq(await db.node.findUniqueOrThrow({ where: { id: node.id } }), {}, ctx());

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Edge type', urn: 'edgetype721.example' } });
  orgId = org.id;
  userId = (await db.user.create({ data: { handle: 'edgetype721-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({ data: { name: 'Types', urn: 'edgetype721.example:types', class: 'knowledge', organizationId: org.id } })).id;
  [a, b, c] = await Promise.all(['a', 'b', 'c'].map((loc) => M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc } }, ctx())));
});

describe('#721 default, omitted and explicit type (pin 2)', () => {
  it('createEdge without a type stores relation; an explicit type is stored trimmed', async () => {
    const plain = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses' }, ctx());
    expect((await row(plain.id)).type).toBe('relation');
    const typed = await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'uses', type: '  Mentions ' }, ctx());
    expect((await row(typed.id)).type).toBe('Mentions');
    expect(await R.Edge.type?.(typed, {}, ctx()) ?? typed.type).toBe('Mentions');
  });

  it('a null type on createEdge is unset (relation), an empty one is BAD_USER_INPUT and writes nothing', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'x', type: null }, ctx());
    expect((await row(e.id)).type).toBe('relation');
    for (const bad of ['', '   ']) {
      await expect(M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'y', type: bad }, ctx()))
        .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    }
    expect(await db.edge.count({ where: { sourceId: a.id } })).toBe(1);
  });

  it('updateEdge that does not mention type keeps it; a null type keeps it; an empty one is refused', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses', type: 'next' }, ctx());
    await M.updateEdge(null, { edgeRef: e.id, description: 'd' }, ctx());
    expect((await row(e.id)).type).toBe('next');
    await M.updateEdge(null, { edgeRef: e.id, description: 'e', type: null }, ctx());
    expect((await row(e.id)).type).toBe('next');
    await expect(M.updateEdge(null, { edgeRef: e.id, type: ' ' }, ctx())).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect((await row(e.id)).type).toBe('next');
  });

  it('an inline edge block on a node write gives relation, or the explicit type', async () => {
    await M.updateNode(null, { input: { ref: a.id, edges: [{ targetRef: b.id, name: 'uses' }, { targetRef: c.id, name: 'cites', type: ' cites-type ' }] } }, ctx());
    const edges = await db.edge.findMany({ where: { sourceId: a.id }, orderBy: { name: 'asc' } });
    expect(edges.map((e) => [e.name, e.type])).toEqual([['cites', 'cites-type'], ['uses', 'relation']]);
    await expect(M.updateNode(null, { input: { ref: a.id, edges: [{ targetRef: b.id, type: '' }] } }, ctx()))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  it('the MCP amalit_create_edge writer stores the type, refuses an empty one, and a replay with another type is a conflict', async () => {
    const auth = { userId, roles: ['ADMIN'], clientId: null } as any;
    const ok = await addEdge({ sourceUrn: a.id, targetUrn: b.id, name: 'uses', type: ' mentions ', auth });
    expect('error' in ok).toBe(false);
    expect((await db.edge.findFirstOrThrow({ where: { sourceId: a.id } })).type).toBe('mentions');
    const empty = await addEdge({ sourceUrn: a.id, targetUrn: c.id, name: 'uses', type: '  ', auth });
    expect(empty).toMatchObject({ error: expect.stringContaining('bad_user_input') });
    const replay = await addEdge({ sourceUrn: a.id, targetUrn: b.id, name: 'uses', type: 'mentions', auth });
    expect('error' in replay).toBe(false);
    const other = await addEdge({ sourceUrn: a.id, targetUrn: b.id, name: 'uses', auth });
    expect(other).toMatchObject({ error: expect.stringContaining('edge_loc_conflict') });
  });
});

describe('#721 label-less typed edge identity (pin 3)', () => {
  it('two label-less edges between one pair with different types do not collide, and a default one keeps the rel loc', async () => {
    const plain = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id }, ctx());
    const mentions = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'mentions' }, ctx());
    const cites = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'cites' }, ctx());
    expect((await row(plain.id)).loc).toBe('a:rel:b');
    expect((await row(mentions.id)).loc).toBe('a:mentions:b');
    expect((await row(cites.id)).loc).toBe('a:cites:b');
  });

  it('an edge whose name is set keeps today\'s loc whatever its type', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses', type: 'mentions' }, ctx());
    expect((await row(e.id)).loc).toBe('a:uses:b');
  });

  it('the derivation is one pair: TS, with the type only naming a label-less non-default edge', () => {
    expect(deriveEdgeLoc('a', null, 'b')).toBe('a:rel:b');
    expect(deriveEdgeLoc('a', null, 'b', 'relation')).toBe('a:rel:b');
    expect(deriveEdgeLoc('a', null, 'b', 'next')).toBe('a:next:b');
    expect(deriveEdgeLoc('a', null, 'b', 'has space')).toBe('a:has-space:b');
    expect(deriveEdgeLoc('a', 'uses', 'b', 'next')).toBe('a:uses:b');
    expect(deriveEdgeLoc('a', '', 'b', 'next')).toBe('a:rel:b'); // an empty name is still a name: today's answer
  });
});

describe('#721 a type change moves no loc, no revision, and moves the edge-set marker (pins 4, 7, 8)', () => {
  it('a derived loc is not rewritten by a type change, an authored one is kept, and no revision is appended', async () => {
    const derived = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'mentions' }, ctx());
    const authored = await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, loc: 'a:my-edge:c' }, ctx());
    const revs = await revisions(a.id);
    const before = await mark(a);
    await M.updateEdge(null, { edgeRef: derived.id, type: 'cites' }, ctx());
    expect(await mark(a)).toBe(before + 1); // the marker moves (pin 8)
    await M.updateEdge(null, { edgeRef: authored.id, type: 'cites' }, ctx());
    expect(await mark(a)).toBe(before + 2);
    expect(await revisions(a.id)).toBe(revs); // and no revision (pin 7)
    expect(await row(derived.id)).toMatchObject({ loc: 'a:mentions:b', locAuthored: false, type: 'cites' });
    expect(await row(authored.id)).toMatchObject({ loc: 'a:my-edge:c', locAuthored: true, type: 'cites' });
  });

  it('a move rebases a derived label-less typed edge by its type, and keeps an authored loc', async () => {
    const derived = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'mentions' }, ctx());
    const authored = await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, loc: 'a:kept:c', type: 'mentions' }, ctx());
    await M.moveNode(null, { sourceRef: a.id, targetUrn: 'hrn:node:edgetype721.example:types:a2' }, ctx());
    expect((await row(derived.id)).loc).toBe('a2:mentions:b');
    expect(await row(authored.id)).toMatchObject({ loc: 'a:kept:c', type: 'mentions' });
  });
});

describe('#721 a label-less edge re-typed, then its endpoint moves: every door lands on the current type\'s loc (BLIND F1)', () => {
  it('subtree move and tombstone archive agree with the derivation from the current type', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'mentions' }, ctx());
    await M.updateEdge(null, { edgeRef: e.id, type: 'cites' }, ctx());
    expect((await row(e.id)).loc).toBe('a:mentions:b'); // stored under the type it was written with
    await M.moveNode(null, { sourceRef: a.id, targetUrn: 'hrn:node:edgetype721.example:types:a2' }, ctx());
    expect((await row(e.id)).loc).toBe(deriveEdgeLoc('a2', null, 'b', 'cites'));

    const f = await M.createEdge(null, { sourceRef: c.id, targetRef: b.id, type: 'mentions' }, ctx());
    await M.updateEdge(null, { edgeRef: f.id, type: 'cites' }, ctx());
    await db.node.update({ where: { id: c.id }, data: { deletedAt: new Date() } });
    await db.$transaction(async (tx) => {
      const plan = await discoverArchivePlan(tx, memoryId, 'c');
      await archiveTombstone(tx, { id: c.id, loc: 'c', memoryId }, plan);
    });
    expect((await row(f.id)).loc).toBe(deriveEdgeLoc(archivedTombstoneLoc('c', c.id), null, 'b', 'cites'));

    // LOCAL P3: the archive path passes locAuthored, so an authored name-less loc keeps its own atom (it only follows its prefix).
    const g = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, loc: 'a2:kept:b', type: 'cites' }, ctx());
    await db.node.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
    await db.$transaction(async (tx) => {
      const plan = await discoverArchivePlan(tx, memoryId, 'a2');
      await archiveTombstone(tx, { id: a.id, loc: 'a2', memoryId }, plan);
    });
    expect((await row(g.id)).loc).toBe(`${archivedTombstoneLoc('a2', a.id)}:kept:b`);
  });
});

describe('#721 the type travels (pin 5)', () => {
  it('cloneMemoryGraphInTx keeps the type, loc and name of every edge', async () => {
    await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'mentions' }, ctx());
    await M.createEdge(null, { sourceRef: a.id, targetRef: c.id, name: 'uses' }, ctx());
    const result = await db.$transaction((tx) => cloneMemoryGraphInTx(tx, {
      ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: memoryId, name: 'copy', newUrn: 'edgetype721.example:copy', targetOrganizationId: orgId,
      ownerUserId: null, groupOwnerUserId: null, actorId: null, copierReadableMemoryIds: null,
    }));
    const copied = await db.edge.findMany({ where: { memoryId: result.memoryId }, orderBy: { loc: 'asc' } });
    expect(copied.map((e) => [e.loc, e.name, e.type])).toEqual([['a:mentions:b', null, 'mentions'], ['a:uses:c', 'uses', 'relation']]);
  });

  it('the Git frontmatter writes type only when it is not the default, and reads back relation when absent', () => {
    const target = { id: 't', loc: 't' };
    const [plain, typed] = buildEdgeFrontmatter([
      { target, name: 'uses', type: 'relation' } as never,
      { target, name: 'uses', type: 'mentions' } as never,
    ]);
    expect(plain).not.toHaveProperty('type');
    expect(typed).toMatchObject({ rel: 'uses', type: 'mentions' });
    expect(Object.keys(typed!).indexOf('type')).toBe(Object.keys(typed!).indexOf('rel') + 1);
  });

  it('the GraphQL Edge reads type, relation for an edge written without one', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses' }, ctx());
    expect(e.type).toBe('relation');
  });
});

describe('#721 a parked typed edge keeps its type when its target arrives (LOCAL P2 at 52709275)', () => {
  it('promotion carries the type; one parked with the default stays relation', async () => {
    const typed = await db.pendingEdge.create({ data: { id: generateId(), sourceId: a.id, targetId: pendingEdgeStableTargetKey(b.id), name: 'parked', type: 'Mentions' } });
    const plain = await db.pendingEdge.create({ data: { id: generateId(), sourceId: a.id, targetId: pendingEdgeStableTargetKey(c.id), name: 'parked plain' } });
    await promotePendingEdgeForTarget(typed.id, b.id);
    await promotePendingEdgeForTarget(plain.id, c.id);
    expect((await db.edge.findFirstOrThrow({ where: { sourceId: a.id, targetId: b.id, name: 'parked' } })).type).toBe('Mentions');
    expect((await db.edge.findFirstOrThrow({ where: { sourceId: a.id, targetId: c.id, name: 'parked plain' } })).type).toBe('relation');
  });
});

describe('#721 a label-less edge whose type changed after it was written still rekeys (BLIND P2 at 52709275)', () => {
  it('rekeys to the current type\'s loc (as a subtree move does), for a typed, a re-typed and a default edge', () => {
    // Written as Mentions (loc carries it), later re-typed to Cites: the stored loc is not the derivation from the CURRENT type.
    const written = deriveEdgeLoc('a', null, 'b', 'Mentions');
    expect(written).toBe('a:Mentions:b');
    expect(rekeyDerivedEdgeLoc(written, 'a', null, 'b', 'x:a', 'b', 'Cites', false)).toBe(deriveEdgeLoc('x:a', null, 'b', 'Cites'));
    expect(rekeyDerivedEdgeLoc(written, 'a', null, 'b', 'a', 'y:b', 'Mentions', false)).toBe(deriveEdgeLoc('a', null, 'y:b', 'Mentions'));
    expect(rekeyDerivedEdgeLoc(deriveEdgeLoc('a', null, 'b'), 'a', null, 'b', 'x:a', 'b', 'Cites', false)).toBe(deriveEdgeLoc('x:a', null, 'b', 'Cites'));
    // #2947 (LOCAL P2): an authored name-less loc is not a derivation: the fallback leaves it alone.
    expect(rekeyDerivedEdgeLoc('a:foo:b', 'a', null, 'b', 'x:a', 'b', 'relation', true)).toBeNull();
    // A named edge never takes this path: a loc that is not its derivation stays unmatched.
    expect(rekeyDerivedEdgeLoc('a:other:b', 'a', 'uses', 'b', 'x:a', 'b', 'Cites', false)).toBeNull();
  });
});
