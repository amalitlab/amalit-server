/**
 * #9341 (#2213 S5, cor:api:120:04): `memoryUsageSummaryPage`, the additive page of `memoryUsageSummary`. Pins: the same gate
 * (a denied memory and a missing one throw one error, as the old field's; no role is Forbidden); one row per node and event
 * type, in the old field's order, with the real total; folded daily reads count in the page as in the old field; the size
 * edges are the shared `pageArgs`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { memoryQueries } from './resolvers.query.memory.js';
import type { Context } from './resolvers.helpers.js';

const Q = memoryQueries as any;
let org: { id: string; urn: string };
let memory: { id: string; urn: string };
let other: { id: string };
let outsider: { id: string };
const admin = () => ({ db, roles: ['ADMIN'], userId: 'admin-user' }) as Context;
const page = (a: Record<string, unknown>, c: Context = admin()) => Q.memoryUsageSummaryPage({}, { memoryRef: memory.id, ...a }, c);

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'usage-page-org', urn: `usage-page-${generateId()}` } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:m`, name: 'm', class: 'knowledge' } });
  other = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:o`, name: 'o', class: 'knowledge' } });
  outsider = await db.user.create({ data: { githubId: 9341, githubUsername: 'usage-page-out', roles: ['READER'] } });
  // 13 nodes: n00..n11 with a read and a write each (24 rows) plus n12 with reads only through the fold (1 row) = 25 rows.
  for (let i = 0; i < 13; i++) {
    const loc = `n${String(i).padStart(2, '0')}`;
    const node = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc } });
    if (i < 12) {
      await db.usageEvent.createMany({ data: [
        { id: generateId(), type: 'read', nodeLoc: loc, nodeId: node.id, memoryId: memory.id },
        { id: generateId(), type: 'write', nodeLoc: loc, nodeId: node.id, memoryId: memory.id },
      ] });
    } else {
      await db.$executeRaw`INSERT INTO usage_node_read_days (memory_id, node_loc, node_id, day, reads) VALUES (${memory.id}, ${loc}, ${node.id}, DATE '2026-01-01', 7)`;
    }
  }
  const x = await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'n00', name: 'x' } });
  await db.usageEvent.create({ data: { id: generateId(), type: 'read', nodeLoc: 'n00', nodeId: x.id, memoryId: other.id } });
});

describe('memoryUsageSummaryPage', () => {
  it('25 rows: the default page has 20, total 25, hasMore; the pages joined equal the old field in its order, folded reads included', async () => {
    const first = await page({});
    expect(first).toMatchObject({ total: 25, hasMore: true });
    expect(first.items).toHaveLength(20);
    const second = await page({ offset: 20 });
    expect(second).toMatchObject({ total: 25, hasMore: false });
    const old = await Q.memoryUsageSummary({}, { memoryRef: memory.id }, admin());
    expect(old).toHaveLength(25);
    expect([...first.items, ...second.items]).toEqual(old);
    expect(old.find((r: any) => r.nodeLoc === 'n12')).toEqual({ nodeLoc: 'n12', type: 'read', count: 7 });
    expect(old.find((r: any) => r.nodeLoc === 'n00' && r.type === 'read').count).toBe(1); // the other memory's n00 is not counted
  });

  it('the size edges follow the shared rules: 0, null, negative, over 200 and an offset past the end', async () => {
    expect(await page({ limit: 0 })).toEqual({ items: [], total: 25, hasMore: true });
    expect((await page({ limit: null })).items).toHaveLength(20);
    expect(await page({ limit: -1 })).toEqual({ items: [], total: 25, hasMore: true });
    expect((await page({ limit: 100_000 })).items).toHaveLength(25);
    expect(await page({ limit: 5, offset: 500 })).toEqual({ items: [], total: 25, hasMore: false });
    expect((await page({ limit: 3, offset: -2 })).items).toEqual((await page({ limit: 3 })).items);
  });

  it('another memory\'s rows are its own, and an empty memory is an empty page with total 0', async () => {
    expect(await Q.memoryUsageSummaryPage({}, { memoryRef: other.id }, admin())).toMatchObject({ total: 1 });
    const empty = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:e`, name: 'e', class: 'knowledge' } });
    expect(await Q.memoryUsageSummaryPage({}, { memoryRef: empty.id }, admin())).toEqual({ items: [], total: 0, hasMore: false });
  });

  it('a non-member is denied exactly like a missing memory, as the old field is (no existence leak)', async () => {
    const c = { db, userId: outsider.id, roles: ['READER'] } as Context;
    const message = 'MEMORY_NOT_FOUND: nothing found for the given ref.';
    await expect(page({}, c)).rejects.toThrow(message);
    await expect(Q.memoryUsageSummaryPage({}, { memoryRef: generateId() }, c)).rejects.toThrow(message);
    await expect(Q.memoryUsageSummary({}, { memoryRef: memory.id }, c)).rejects.toThrow(message);
  });

  it('a caller with no role is rejected by the READER gate, before any read', async () => {
    await expect(page({}, { workerCredential: null, db, roles: [] } as Context)).rejects.toThrow('Forbidden');
  });
});
