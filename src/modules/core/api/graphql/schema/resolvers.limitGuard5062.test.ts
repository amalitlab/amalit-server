/**
 * #5062 (S4a of #2213): a NEGATIVE `limit` on `nodeUsage`, `nodeEdgeRemovals` and `nodeRevisions` is an empty list, as in
 * `clampListTake`, `pageArgs` and every `<field>Page` sibling. Before, the value went to `take` as given and Prisma read a
 * negative `take` from the far end of the order, so `limit: -1` returned the OLDEST row.
 *
 * #8601 (a slice of #2212, cor:api:120:04): `nodeUsage` and `nodeRevisions` now stop at LIST_PAGE_MAX (200), the ceiling of
 * every list (a limit over it is served as 200, never a refusal); their page answers are `usageEventsPage(loc:)` and
 * `nodeRevisionsPage`. `nodeEdgeRemovals` keeps NO ceiling: the CLI's `node edge-removals --limit` documents "no upper bound"
 * and the field has no page sibling or offset, so a cap would silently shorten that caller's result with no way to read the
 * rest (the gate's pre-check clause). The default stays 20. Access answers are unchanged.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { LIST_PAGE_MAX } from '../../../../../shared/api/graphql/listTake.js';

const Q = resolvers.Query as any;
const ROWS = LIST_PAGE_MAX + 5; // past the default of 20 and past the ceiling, so a ceiling shows (five rows over it)
const T0 = Date.UTC(2026, 0, 1);
const adminCtx = (): Context => ({ db, roles: ['ADMIN'], userId: 'admin-user' }) as Context;

let nodeId: string;
let memoryId: string;
let nodeRef: string;
let outsiderId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'lg-org', urn: `lg-org-${generateId()}` } });
  const mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:mem`, name: 'mem', class: 'knowledge' } });
  memoryId = mem.id;
  const node = await db.node.create({ data: { id: generateId(), memoryId, loc: 'guide', name: 'Guide' } });
  nodeId = node.id;
  nodeRef = node.id;
  const t0 = T0;
  const at = (i: number) => new Date(t0 + i * 1000); // strictly increasing, so "newest first" is index descending
  const idx = Array.from({ length: ROWS }, (_, i) => i);
  await db.nodeRevision.createMany({ data: idx.map((i) => ({ id: generateId(), nodeId, memoryId, loc: 'guide', name: `v${i}`, createdAt: at(i) })) });
  await db.nodeEdgeRemoval.createMany({
    data: idx.map((i) => ({
      id: generateId(), sourceId: nodeId, memoryId, edgeId: generateId(), edgeLoc: `e${i}`, targetId: generateId(),
      targetMemoryId: memoryId, targetLoc: `t${i}`, reason: 'TARGET_HARD_DELETED', createdAt: at(i),
    })),
  });
  await db.usageEvent.createMany({ data: idx.map((i) => ({ id: generateId(), type: 'read', nodeLoc: 'guide', nodeId, memoryId, createdAt: at(i) })) });
  outsiderId = (await db.user.create({ data: { githubId: 50621, githubUsername: 'lg-out', roles: ['READER'] } })).id;
});

// [field, rows an over-ceiling limit returns, run]: the ceiling lands on two fields; `nodeEdgeRemovals` keeps none (every row).
type Run = (limit?: number, ctx?: Context) => Promise<unknown[]>;
const FIELDS: Array<[string, number, Run]> = [
  ['nodeUsage', LIST_PAGE_MAX, (limit, ctx = adminCtx()) => Q.nodeUsage(null, { loc: 'guide', ...(limit === undefined ? {} : { limit }) }, ctx)],
  ['nodeEdgeRemovals', ROWS, (limit, ctx = adminCtx()) => Q.nodeEdgeRemovals(null, { nodeRef, ...(limit === undefined ? {} : { limit }) }, ctx)],
  ['nodeRevisions', LIST_PAGE_MAX, (limit, ctx = adminCtx()) => Q.nodeRevisions(null, { nodeRef, ...(limit === undefined ? {} : { limit }) }, ctx)],
];

describe.each(FIELDS)('%s limit guard (#5062)', (_name, overCeiling, run) => {
  it.each([-1, -5, -100000])('limit %i is an empty list (not the far end of the order)', async (limit) => {
    expect(await run(limit)).toEqual([]);
  });
  it('limit 0 is an empty list', async () => {
    expect(await run(0)).toEqual([]);
  });
  it('a limit over the ceiling returns the ceiling (nodeUsage, nodeRevisions) or every row (nodeEdgeRemovals) (#8601)', async () => {
    expect(await run(100000)).toHaveLength(overCeiling);
    expect(await run(LIST_PAGE_MAX + 1)).toHaveLength(Math.min(overCeiling, LIST_PAGE_MAX + 1));
  });
  it('the ceiling itself and the rows just under it are served as asked (#8601)', async () => {
    expect(await run(LIST_PAGE_MAX)).toHaveLength(LIST_PAGE_MAX);
    expect(await run(LIST_PAGE_MAX - 1)).toHaveLength(LIST_PAGE_MAX - 1);
  });
  it('a capped list is newest first: the newest row leads, the last row is the ceiling-th newest and the oldest rows over the ceiling are absent where capped (#8601)', async () => {
    const rows = (await run(100000)) as Array<{ createdAt: Date }>;
    const times = rows.map((r) => r.createdAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times[0]).toBe(T0 + (ROWS - 1) * 1000);
    expect(times.at(-1)).toBe(T0 + (ROWS - overCeiling) * 1000); // row index ROWS - overCeiling is the last of the newest `overCeiling`
  });
  it('the ceiling is 200 (a change of LIST_PAGE_MAX is a decision, not a side effect of this file)', () => {
    expect(LIST_PAGE_MAX).toBe(200);
  });
  it('the default is 20, and an explicit 20 or smaller limit is honoured', async () => {
    expect(await run()).toHaveLength(20);
    expect(await run(20)).toHaveLength(20);
    expect(await run(7)).toHaveLength(7);
  });
  it('newest first, unchanged by the guard', async () => {
    const rows = (await run(3)) as Array<{ createdAt: Date }>;
    expect(rows.map((r) => r.createdAt.getTime())).toEqual([...rows.map((r) => r.createdAt.getTime())].sort((a, b) => b - a));
  });
  it('access unchanged: a caller who cannot read the memory gets an empty list, whatever the limit', async () => {
    const outsider = { db, roles: ['READER'], userId: outsiderId } as Context;
    expect(await run(undefined, outsider)).toEqual([]);
    expect(await run(-1, outsider)).toEqual([]);
    expect(await run(100000, outsider)).toEqual([]);
  });
});
