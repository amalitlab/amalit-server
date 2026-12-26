/**
 * hadron-internal#82 item 4: `edge` and `edges` apply one rule (hadron-internal#79): the memory that holds the edge and the memory of each
 * end must be readable. They reach it by two routes (`edge` per memory, `edges` over the whole readable set), so this pins that a memory
 * outside the reader's readable set drops the edge on BOTH, whichever of the three places it sits in, and that the same edge is listed on
 * both once the memory is readable. The refactor that put the two behind one predicate must not widen or narrow either.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { edgeGate } from '../../modules/core/api/graphql/schema/resolvers.query.edge.js';
import { getAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { listableMemories } from '../../modules/core/api/graphql/schema/resolvers.nodeBatchEdges.js';

const Q = resolvers.Query as any;
let reader: string, other: string, near: string, mine: string, theirs: string;
let nodeMine: string, nodeMine2: string, nodeTheirs: string;
const ctx = (): Context => ({ db, userId: reader, roles: ['READER'] }) as Context;
const memory = (slug: string, userId: string) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `eg82:${slug}`, class: 'personal', userId, ownerUserId: userId, vectorIndexEnabled: false } as never }).then((m) => m.id);
const node = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc } }).then((n) => n.id);
const edge = (name: string, memoryId: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), loc: `e:${name}`, name, memoryId, sourceId, targetId } as never });

/** What each surface returns for the edge `name`: [by id on `edge`, listed on `edges`]. */
async function surfaces(name: string): Promise<[boolean, boolean]> {
  const row = await db.edge.findFirstOrThrow({ where: { name } });
  const one = await Q.edge({}, { ref: row.id }, ctx());
  const page = await Q.edges({}, { filter: {} }, ctx());
  return [one?.id === row.id, page.items.some((e: any) => e.id === row.id)];
}

beforeEach(async () => {
  await cleanDb(db);
  const user = async (handle: string) => (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'] } })).id;
  [reader, other] = [await user('eg82-reader'), await user('eg82-other')];
  mine = await memory('mine', reader);
  near = await memory('near', reader);
  theirs = await memory('theirs', other);
  nodeMine = await node(mine, 'mine');
  nodeMine2 = await node(near, 'mine2');
  nodeTheirs = await node(theirs, 'theirs');
});

describe('edge and edges drop an edge with a memory outside the readable set, in each of the three places', () => {
  it('control: an edge held in a readable memory between two readable ends is returned by both', async () => {
    await edge('ok', mine, nodeMine, nodeMine2);
    expect(await surfaces('ok')).toEqual([true, true]);
  });

  it('the far END in an unreadable memory: dropped by both', async () => {
    await edge('far-target', mine, nodeMine, nodeTheirs);
    await edge('far-source', mine, nodeTheirs, nodeMine);
    expect(await surfaces('far-target')).toEqual([false, false]);
    expect(await surfaces('far-source')).toEqual([false, false]);
  });

  it('the HOLDING memory unreadable, both ends readable: dropped by both', async () => {
    await edge('held-away', theirs, nodeMine, nodeMine2);
    expect(await surfaces('held-away')).toEqual([false, false]);
  });

  it('the same edges are returned by both once the memory is readable (a share), so the drop was the gate and nothing else', async () => {
    await edge('far-target', mine, nodeMine, nodeTheirs);
    await edge('held-away', theirs, nodeMine, nodeMine2);
    await db.memoryShare.create({ data: { memoryId: theirs, granteeId: reader, grantorId: other, role: 'reader' } });
    expect(await surfaces('far-target')).toEqual([true, true]);
    expect(await surfaces('held-away')).toEqual([true, true]);
  });
});

describe('edgeGate: its predicate and its database filter are one rule', () => {
  it('for every subset of the three memories as the readable set, `admits` and `where` pick the same edges', async () => {
    const third = await memory('third', reader);
    const nodeThird = await node(third, 'third');
    const placements: Array<[string, string, string, string]> = [
      ['e1', mine, nodeMine, nodeMine2], ['e2', mine, nodeMine, nodeThird], ['e3', near, nodeThird, nodeMine2], ['e4', third, nodeMine2, nodeThird],
      // The holder is a memory neither end is in, so the holder check cannot be satisfied by an end's memory (dropping it fails here).
      ['e5', third, nodeMine, nodeMine2],
    ];
    for (const [name, holder, from, to] of placements) await edge(name, holder, from, to);
    const rows = await db.edge.findMany({ include: { source: { select: { memoryId: true } }, target: { select: { memoryId: true } } } });
    const all = [mine, near, third];
    for (let mask = 0; mask < 8; mask++) {
      const readable = all.filter((_m, i) => mask & (1 << i));
      const gate = edgeGate(readable);
      const viaWhere = new Set((await db.edge.findMany({ where: { AND: [gate.where] }, select: { id: true } })).map((e) => e.id));
      for (const r of rows) {
        expect(viaWhere.has(r.id), `${r.name} with readable ${readable.length ? mask : 'none'}`).toBe(gate.admits({ edge: r.memoryId, source: r.source.memoryId, target: r.target.memoryId }));
      }
    }
  });
});

describe('edgeGate: each of the three positions is checked, and each answer is stated (not only that the two forms agree)', () => {
  it('one edge with a holder, a source and a target in three different memories: admitted only when all three are readable, on `admits` and on `where`', async () => {
    const holder = await memory('holder', reader);
    await edge('three', holder, nodeMine, nodeMine2); // held in `holder`, source in `mine`, target in `near`
    const row = await db.edge.findFirstOrThrow({ where: { name: 'three' }, include: { source: { select: { memoryId: true } }, target: { select: { memoryId: true } } } });
    const at = { edge: holder, source: mine, target: near };
    expect([row.memoryId, row.source.memoryId, row.target.memoryId]).toEqual([at.edge, at.source, at.target]);
    const cases: Array<[string, string[], boolean]> = [
      ['all three readable', [holder, mine, near], true],
      ['the holder missing', [mine, near], false],
      ['the source missing', [holder, near], false],
      ['the target missing', [holder, mine], false],
      ['only the holder', [holder], false],
      ['none', [], false],
    ];
    for (const [label, readable, expected] of cases) {
      const gate = edgeGate(readable);
      expect(gate.admits(at), `admits: ${label}`).toBe(expected);
      const listed = await db.edge.findMany({ where: { AND: [gate.where] }, select: { id: true } });
      expect(listed.some((e) => e.id === row.id), `where: ${label}`).toBe(expected);
    }
  });
});

describe('an App key (a caller with no user)', () => {
  /** An App with its own App memory (readable to its key), and PUBLIC knowledge memories (readable per memory, not in the readable set). */
  async function world() {
    const org = await db.organization.create({ data: { id: generateId(), name: 'eg82', urn: 'eg82org' } });
    const app = await db.app.create({ data: { id: generateId(), name: 'eg82app', urn: 'eg82org:app', organizationId: org.id } });
    const pub = (slug: string) => db.memory.create({ data: { id: generateId(), name: slug, urn: `eg82org:${slug}`, class: 'knowledge', visibility: 'PUBLIC', organizationId: org.id, vectorIndexEnabled: false } as never });
    const own = await db.memory.create({ data: { id: generateId(), name: 'own', urn: 'eg82org:own', class: 'app', appId: app.id, organizationId: org.id, vectorIndexEnabled: false } as never });
    const [home, holder] = [await pub('home'), await pub('holder')];
    const a = await node(home.id, 'pa');
    const b = await node(home.id, 'pb');
    const key = { db, appId: app.id, roles: [], clientId: `app:${app.id}` } as unknown as Context;
    return { own, home, holder, a, b, key };
  }
  const listedIds = async (key: Context) => (await Q.edges({}, { filter: {} }, key)).items.map((x: any) => x.id);

  it('is refused, by `edge` and by `edges`, an edge HELD in a PUBLIC knowledge memory between two nodes it may read: the holder must be in the readable set', async () => {
    // The per-memory form admits a PUBLIC knowledge memory to a pure App key (readsPublicKnowledgeWithoutUser), the readable set does not,
    // so only the holder's own set check keeps a public holder out. Both ends are public too: the ends alone would admit them.
    const { holder, a, b, key } = await world();
    const e = await edge('pub-held', holder.id, a, b);
    // Positive control: the per-memory check admits this very holder and both ends to the key, and the holder is still not in its readable
    // set, so the refusal below can only come from the holder check.
    expect([...(await listableMemories(null, key, [holder.id]))]).toEqual([holder.id]);
    expect((await getAccessibleMemoryIds(key)).includes(holder.id)).toBe(false);
    expect(await Q.edge({}, { ref: e.id }, key)).toBeNull();
    expect(await listedIds(key)).not.toContain(e.id);
  });

  it('control: the same two PUBLIC ends are read by the key when the edge is held in a memory of its own readable set', async () => {
    const { own, a, b, key } = await world();
    expect((await getAccessibleMemoryIds(key)).includes(own.id)).toBe(true);
    const e = await edge('own-held', own.id, a, b);
    expect((await Q.edge({}, { ref: e.id }, key))?.id).toBe(e.id);
  });

  it('`edge` asks the ends per memory: a PUBLIC knowledge end outside the readable set is admitted, and `edges` (the set) leaves it out', async () => {
    // Pins the reason `edgeMemoriesReadable` keeps the per-memory form for the ends: asking the set for them would narrow `edge` here.
    const { own, a, b, key } = await world();
    const readable = await getAccessibleMemoryIds(key);
    const ends = [(await db.node.findUniqueOrThrow({ where: { id: a } })).memoryId, (await db.node.findUniqueOrThrow({ where: { id: b } })).memoryId];
    expect(ends.every((m) => !readable.includes(m))).toBe(true); // the set form does not admit the ends
    expect([...(await listableMemories(null, key, ends))].sort()).toEqual([...new Set(ends)].sort()); // the per-memory form does
    const e = await edge('pub-ends', own.id, a, b);
    expect((await Q.edge({}, { ref: e.id }, key))?.id).toBe(e.id);
    expect(await listedIds(key)).not.toContain(e.id);
  });
});
