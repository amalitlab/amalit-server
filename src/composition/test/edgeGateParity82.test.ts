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
import { edgeReadableWithin } from '../../modules/core/api/graphql/schema/resolvers.query.edge.js';

const Q = resolvers.Query as any;
let reader: string, other: string, near: string, mine: string, theirs: string;
let nodeMine: string, nodeMine2: string, nodeTheirs: string;
const ctx = (): Context => ({ db, userId: reader, roles: ['READER'] }) as Context;
const memory = (slug: string, userId: string) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `eg82:${slug}`, class: 'private', userId, ownerUserId: userId, vectorIndexEnabled: false } as never }).then((m) => m.id);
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
    await db.memory.update({ where: { id: theirs }, data: { class: 'personal' } });
    await db.memoryShare.create({ data: { memoryId: theirs, granteeId: reader, grantorId: other, role: 'reader' } });
    expect(await surfaces('far-target')).toEqual([true, true]);
    expect(await surfaces('held-away')).toEqual([true, true]);
  });
});

describe('edgeReadableWithin: the predicate both surfaces state', () => {
  it('needs the holder and both ends in the set', () => {
    const set = new Set(['a', 'b', 'c']);
    expect(edgeReadableWithin(set, { edge: 'a', source: 'b', target: 'c' })).toBe(true);
    for (const missing of ['edge', 'source', 'target'] as const) {
      expect(edgeReadableWithin(set, { edge: 'a', source: 'b', target: 'c', [missing]: 'x' })).toBe(false);
    }
  });
});
