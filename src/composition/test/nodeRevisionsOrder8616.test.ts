/**
 * #8616: `nodeRevisions` (the list) cuts at `limit` in a TOTAL order and reads only snapshots the caller may read.
 * - the order ends in `id desc` (as `nodeRevisionsPage` and `nodeEdgeRemovals` do), so a cut inside equal timestamps is the same on
 *   every call (the list has no offset; paging through ties is `nodeRevisionsPage`'s, which shares the order);
 * - the per-snapshot memory gate is in the `where`, before `take`, so a node whose newest snapshots were captured in a memory the
 *   caller cannot read still returns `limit` readable ones, not fewer.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;

let memoryA: string; // the caller reads it; the node lives here now
let memoryA2: string; // a second memory of the caller's organization, also readable: history captured there is the caller's to read
let memoryB: string; // another organization's: the caller is no member, so cannot read it
let nodeId: string;
let reader: Context;
const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 1000);

beforeEach(async () => {
  revNo = 0;
  await cleanDb(db);
  const orgA = await db.organization.create({ data: { id: generateId(), name: 'rv-a', urn: `rv-a-${generateId()}` } });
  const orgB = await db.organization.create({ data: { id: generateId(), name: 'rv-b', urn: `rv-b-${generateId()}` } });
  const user = await db.user.create({ data: { githubId: 86160, githubUsername: 'rv-reader', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: orgA.id, userId: user.id, role: 'READER' } });
  memoryA = (await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:mem`, name: 'a', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
  memoryA2 = (await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:mem2`, name: 'a2', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
  memoryB = (await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:mem`, name: 'b', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
  nodeId = (await db.node.create({ data: { id: generateId(), memoryId: memoryA, loc: 'guide', name: 'Guide' } })).id;
  reader = { db, roles: ['READER'], userId: user.id } as Context;
});

let revNo = 0;
const rev = (name: string, memoryId: string | null, i: number, id = generateId()) =>
  ({ id, nodeId, memoryId, loc: 'guide', name, tags: [], changes: [], revNo: revNo++, createdAt: at(i) });
const list = (limit?: number) => Q.nodeRevisions(null, { nodeRef: nodeId, ...(limit === undefined ? {} : { limit }) }, reader) as Promise<Array<{ id: string; name: string }>>;

describe('nodeRevisions: a total order (#8616 item 1)', () => {
  // Rows inserted in either id order: without an `id` key the tie order follows whatever the plan returns, so one of the two
  // arrangements breaks it whichever way the scan runs.
  it.each([['ascending', false], ['descending', true]])('equal timestamps are ordered by id desc, so the cut inside them is the same every call (rows inserted %s)', async (_label, reverse) => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) => `rv8616-${s}-${generateId()}`).sort();
    const insertOrder = reverse ? [...ids].reverse() : ids;
    await db.nodeRevision.createMany({ data: insertOrder.map((id, k) => rev(`t${k}`, memoryA, 5, id)) });
    const expected = [...ids].sort().reverse();
    expect((await list(100)).map((r) => r.id)).toEqual(expected);
    expect((await list(3)).map((r) => r.id)).toEqual(expected.slice(0, 3));
    expect((await list(3)).map((r) => r.id)).toEqual(expected.slice(0, 3));
  });

  it('the list and the page agree on the order, ties included', async () => {
    const ids = ['a', 'b', 'c', 'd'].map((s) => `rv8616-${s}-${generateId()}`);
    await db.nodeRevision.createMany({ data: ids.map((id, k) => rev(`t${k}`, memoryA, 5, id)) });
    const page = await Q.nodeRevisionsPage(null, { nodeRef: nodeId, limit: 100, offset: 0 }, reader);
    const expected = [...ids].sort().reverse();
    expect((await list(100)).map((r) => r.id)).toEqual(expected);
    expect(page.items.map((r: { id: string }) => r.id)).toEqual(expected);
  });
});

describe('nodeRevisions: the memory gate is before the cut (#8616 item 2)', () => {
  it('newest snapshots from a memory the caller cannot read do not shorten the page', async () => {
    await db.nodeRevision.createMany({ data: [
      ...Array.from({ length: 8 }, (_, i) => rev(`old${i}`, memoryA, i)),
      ...Array.from({ length: 6 }, (_, i) => rev(`hidden${i}`, memoryB, 100 + i)),
    ] });
    const rows = await list(5);
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.name)).toEqual(['old7', 'old6', 'old5', 'old4', 'old3']);
  });

  it('never returns a snapshot of the unreadable memory, at any limit', async () => {
    await db.nodeRevision.createMany({ data: [
      ...Array.from({ length: 4 }, (_, i) => rev(`mine${i}`, memoryA, i)),
      ...Array.from({ length: 4 }, (_, i) => rev(`hidden${i}`, memoryB, 50 + i)),
    ] });
    for (const limit of [1, 4, 8, 100]) {
      expect((await list(limit)).some((r) => r.name.startsWith('hidden'))).toBe(false);
    }
    expect((await list(100)).map((r) => r.name)).toEqual(['mine3', 'mine2', 'mine1', 'mine0']);
  });

  it('snapshots from another memory the caller CAN read are returned, in order (the gate is the accessible set, not the current memory)', async () => {
    await db.nodeRevision.createMany({ data: [
      rev('cur0', memoryA, 1), rev('other1', memoryA2, 2), rev('hidden', memoryB, 3), rev('other2', memoryA2, 4), rev('cur1', memoryA, 5),
    ] });
    expect((await list(100)).map((r) => r.name)).toEqual(['cur1', 'other2', 'other1', 'cur0']);
    expect((await list(3)).map((r) => r.name)).toEqual(['cur1', 'other2', 'other1']);
  });

  it('a legacy snapshot (no memory) still reads as the node\'s own, in order', async () => {
    await db.nodeRevision.createMany({ data: [rev('legacy', null, 1), rev('current', memoryA, 2), rev('hidden', memoryB, 3)] });
    expect((await list(100)).map((r) => r.name)).toEqual(['current', 'legacy']);
  });

  it('a caller who cannot read the node\'s memory still gets an empty list', async () => {
    await db.nodeRevision.createMany({ data: [rev('x', memoryA, 1)] });
    const stranger = await db.user.create({ data: { githubId: 86161, githubUsername: 'rv-stranger', roles: ['READER'] } });
    expect(await Q.nodeRevisions(null, { nodeRef: nodeId, limit: 100 }, { db, roles: ['READER'], userId: stranger.id } as Context)).toEqual([]);
  });
});
