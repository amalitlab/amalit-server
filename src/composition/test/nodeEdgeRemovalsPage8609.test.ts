/**
 * #8609 (slice of #2212): `nodeEdgeRemovalsPage(nodeRef, limit, offset) { items total hasMore }`, the page sibling of
 * `nodeEdgeRemovals` (#2517). Same admission (`nodeRevisionsScope`) and the same per-entry masking of the target's address
 * and the edge's own loc; the old field is left as it is, UNCAPPED (the CLI documents `--limit` as having no upper bound,
 * so a cap waits for the CLI to move to this page). The rows are written directly: what is under test is the read.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { generateId } from '../../shared/lib/id.js';

type Row = Record<string, unknown>;
type Page = { items: Row[]; total: number; hasMore: boolean };

let admin: { id: string };
let reader: { id: string };
let mem: { id: string };
let memB: { id: string };
let source: { id: string };

const adminCtx = (): Context => ({ db, roles: ['ADMIN'], userId: admin.id }) as Context;
const readerCtx = (): Context => ({ db, roles: ['READER'], userId: reader.id }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'erp-org', urn: 'erp-org' } });
  const orgB = await db.organization.create({ data: { id: generateId(), name: 'erp-b', urn: 'erp-b' } });
  admin = await db.user.create({ data: { githubId: 86090, githubUsername: 'erp-admin', handle: 'erp-admin', roles: ['ADMIN'] } });
  reader = await db.user.create({ data: { githubId: 86091, githubUsername: 'erp-reader', handle: 'erp-reader', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'erp-org:m', name: 'm', class: 'knowledge' }, select: { id: true } });
  memB = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: 'erp-b:m', name: 'mb', class: 'knowledge' }, select: { id: true } });
  source = await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'src', name: 'src' } });
});

/** `n` removal entries on `source`, newest first by their index, recorded in `memoryId` with the target in `targetMemoryId`. */
async function removals(n: number, opts: { memoryId?: string; targetMemoryId?: string; sameInstant?: boolean; tag?: string } = {}) {
  const at = new Date('2026-01-01T00:00:00Z');
  const tag = opts.tag ?? 'e';
  await db.nodeEdgeRemoval.createMany({
    data: Array.from({ length: n }, (_, i) => ({
      id: generateId(),
      sourceId: source.id,
      memoryId: opts.memoryId ?? mem.id,
      edgeId: generateId(),
      edgeLoc: `src:${tag}${i}`,
      edgeName: 'depends_on',
      targetId: generateId(),
      targetMemoryId: opts.targetMemoryId ?? mem.id,
      targetLoc: `tgt-${tag}${i}`,
      reason: 'TARGET_HARD_DELETED',
      removedBy: admin.id,
      createdAt: opts.sameInstant ? at : new Date(at.getTime() + i * 1000),
    })),
  });
}

const old = (nodeRef: string, limit: number | undefined, ctx: Context) =>
  resolvers.Query.nodeEdgeRemovals({}, { nodeRef, limit }, ctx) as Promise<Row[]>;
const page = (nodeRef: string, args: { limit?: number | null; offset?: number | null }, ctx: Context) =>
  resolvers.Query.nodeEdgeRemovalsPage({}, { nodeRef, ...args }, ctx) as Promise<Page>;
const ids = (rows: Row[]) => rows.map((r) => r.id);

describe('#8609 nodeEdgeRemovalsPage: the same rows as nodeEdgeRemovals', () => {
  it.each([0, 1, 7, 12, 20, 50])('the first page of limit %i is what the old field answers for that limit', async (limit) => {
    await removals(12);
    const p = await page(source.id, { limit }, adminCtx());
    expect(p.items.length).toBe(Math.min(limit, 12));
    expect(ids(p.items)).toEqual(ids(await old(source.id, limit, adminCtx())));
    expect(p.items).toEqual(await old(source.id, limit, adminCtx()));
  });

  it('answers 20 by default, as the old field does', async () => {
    await removals(25);
    const p = await page(source.id, {}, adminCtx());
    expect(p.items).toHaveLength(20);
    expect(p.items).toEqual(await old(source.id, undefined, adminCtx()));
    expect(p).toMatchObject({ total: 25, hasMore: true });
  });

  it('accepts the node by its URN as well as its id', async () => {
    await removals(3);
    const n = await db.node.findUniqueOrThrow({ where: { id: source.id }, select: { loc: true } });
    const byUrn = await page(`hrn:node:erp-org:m:${n.loc}`, { limit: 5 }, adminCtx());
    expect(ids(byUrn.items)).toEqual(ids((await page(source.id, { limit: 5 }, adminCtx())).items));
    expect(byUrn.total).toBe(3);
  });
});

describe('#8609 nodeEdgeRemovalsPage: total, hasMore and paging', () => {
  it('walks every row exactly once with the same newest-first order, with a correct total and hasMore', async () => {
    await removals(23);
    const all = await old(source.id, 100, adminCtx());
    const seen: unknown[] = [];
    for (const [offset, hasMore] of [[0, true], [10, true], [20, false]] as const) {
      const p = await page(source.id, { limit: 10, offset }, adminCtx());
      expect(p.total).toBe(23);
      expect(p.hasMore).toBe(hasMore);
      seen.push(...ids(p.items));
    }
    expect(seen).toEqual(ids(all));
    expect(new Set(seen).size).toBe(23);
  });

  it('breaks a tie on createdAt by id, so the pages never repeat or skip a row', async () => {
    await removals(15, { sameInstant: true });
    const seen: unknown[] = [];
    for (const offset of [0, 4, 8, 12]) seen.push(...ids((await page(source.id, { limit: 4, offset }, adminCtx())).items));
    expect(new Set(seen).size).toBe(15);
    expect(seen).toEqual([...seen].sort().reverse());
    expect(seen).toEqual(ids(await old(source.id, 15, adminCtx())));
  });

  it('is an exact fit at the end: no more, and an offset past the end is an empty page with the real total', async () => {
    await removals(10);
    expect(await page(source.id, { limit: 10 }, adminCtx())).toMatchObject({ total: 10, hasMore: false });
    const past = await page(source.id, { limit: 10, offset: 500 }, adminCtx());
    expect(past).toEqual({ items: [], total: 10, hasMore: false });
  });

  it('keeps the sibling page limits: 0 and a negative limit are an empty page with the total, an over-large one is clamped to 200', async () => {
    await removals(205);
    expect(await page(source.id, { limit: 0 }, adminCtx())).toMatchObject({ items: [], total: 205, hasMore: true });
    expect((await page(source.id, { limit: -3 }, adminCtx())).items).toEqual([]);
    const big = await page(source.id, { limit: 9999 }, adminCtx());
    expect(big.items).toHaveLength(200);
    expect(big).toMatchObject({ total: 205, hasMore: true });
  });

  it('a negative offset is read as 0', async () => {
    await removals(5);
    const first = await page(source.id, { limit: 3, offset: 0 }, adminCtx());
    expect(await page(source.id, { limit: 3, offset: -7 }, adminCtx())).toEqual(first);
    expect(first).toMatchObject({ total: 5, hasMore: true });
  });

  it('a node with no entries is an empty page', async () => {
    expect(await page(source.id, {}, adminCtx())).toEqual({ items: [], total: 0, hasMore: false });
  });
});

describe('#8609 nodeEdgeRemovals itself is unchanged and stays uncapped here', () => {
  it('answers more than 200 rows for a larger limit: the CLI documents --limit as having no upper bound', async () => {
    await removals(205);
    expect(await old(source.id, 1000, adminCtx())).toHaveLength(205);
    expect(await old(source.id, undefined, adminCtx())).toHaveLength(20);
  });
});

describe('#8609 nodeEdgeRemovalsPage: the same admission and the same masking as nodeEdgeRemovals', () => {
  it('hides the target loc and the edge loc where the target memory is unreadable; the masked entries are still listed and counted', async () => {
    await removals(2, { targetMemoryId: memB.id, tag: 'hid' });
    await removals(2, { tag: 'vis' });
    const asReader = await page(source.id, { limit: 10 }, readerCtx());
    expect(asReader.total).toBe(4);
    const hidden = asReader.items.filter((r) => r.targetMemoryId === memB.id);
    expect(hidden).toHaveLength(2);
    for (const r of hidden) {
      expect(r.targetLoc).toBeNull();
      expect(r.edgeLoc).toBeNull();
      expect(r.targetId).toEqual(expect.any(String));
    }
    for (const r of asReader.items.filter((x) => x.targetMemoryId !== memB.id)) expect(r.targetLoc).toEqual(expect.stringContaining('tgt-vis'));
    // Row for row what the old field answers the same caller, and the admin sees the real addresses.
    expect(asReader.items).toEqual(await old(source.id, 10, readerCtx()));
    expect((await page(source.id, { limit: 10 }, adminCtx())).items.every((r) => r.targetLoc !== null && r.edgeLoc !== null)).toBe(true);
  });

  it('leaves out entries recorded in a memory the caller cannot read, and does not count them', async () => {
    await removals(3, { memoryId: memB.id, tag: 'old' });
    await removals(2, { tag: 'own' });
    const asReader = await page(source.id, { limit: 10 }, readerCtx());
    expect(asReader.items).toHaveLength(2);
    expect(asReader.total).toBe(2);
    expect(asReader.hasMore).toBe(false);
    expect(asReader.items).toEqual(await old(source.id, 10, readerCtx()));
    expect((await page(source.id, { limit: 10 }, adminCtx())).total).toBe(5);
  });

  it('the memory gate runs before the page is cut: hidden entries never shorten a page', async () => {
    await removals(6, { memoryId: memB.id, tag: 'old' });
    await removals(4, { tag: 'own' });
    const p = await page(source.id, { limit: 4 }, readerCtx());
    expect(p.items).toHaveLength(4);
    expect(p).toMatchObject({ total: 4, hasMore: false });
  });

  it('a node the caller cannot read is an empty page, like the old field, and so is an unknown node', async () => {
    await removals(3);
    const orgC = await db.organization.create({ data: { id: generateId(), name: 'erp-c', urn: 'erp-c' } });
    const outsider = await db.user.create({ data: { githubId: 86092, githubUsername: 'erp-out', handle: 'erp-out', roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: orgC.id, userId: outsider.id, role: 'READER' } });
    const outCtx = { db, roles: ['READER'], userId: outsider.id } as Context;
    const empty = { items: [], total: 0, hasMore: false };
    expect(await page(source.id, {}, outCtx)).toEqual(empty);
    expect(await old(source.id, undefined, outCtx)).toEqual([]);
    expect(await page(generateId(), {}, readerCtx())).toEqual(empty);
  });

  it('a malformed node ref is refused the way the old field refuses it', async () => {
    const refusal = (p: Promise<unknown>) => p.then(() => 'read', (e: { extensions?: { code?: string } }) => e.extensions?.code ?? String(e));
    const bare = 'not-a-urn:nope';
    const fromPage = await refusal(page(bare, {}, adminCtx()));
    expect(fromPage).not.toBe('read');
    expect(fromPage).toEqual(await refusal(old(bare, undefined, adminCtx())));
  });

  it('requires a READER role, as the old field does', async () => {
    const anon = { db, roles: [] } as unknown as Context;
    const refusal = (p: Promise<unknown>) => p.then(() => 'read', (e: { extensions?: { code?: string } }) => e.extensions?.code ?? String(e));
    const a = await refusal(page(source.id, {}, anon));
    expect(a).not.toBe('read');
    expect(a).toEqual(await refusal(old(source.id, undefined, anon)));
  });
});
