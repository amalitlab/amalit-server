/**
 * #6835 — an edge delete does not run the governed-comment lookups for an edge that is not a comment edge.
 *
 * `hadron_edges_governed_immutable()` (prisma/comment-invariants.sql) fires FOR EACH ROW on every edge delete. For an ordinary edge
 * (`governed_kind` NULL) or an INCLUDE edge it must decide "not a comment edge" from the row alone, without reading `nodes` or
 * `memories`: a cached plan made while `nodes` was small could otherwise scan it once per deleted edge (Cedar's measurement: 4,000
 * ordinary edges, 4,000 sequential scans). The outcome for a comment edge is unchanged (cor:dmo:110:04, spec FIT on the issue):
 * refused while the comment node and its memory both exist, allowed once either is gone.
 *
 * The read is measured with the transaction's own scan counters (pg_stat_xact_user_tables), so no timing or plan choice is involved.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, seedRootNode } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

let admin: { id: string };
let memory: { id: string };
const as = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

const node = (loc: string) => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: loc, abstract: loc, content: `Body ${loc}` },
});
const REMOVED_WITH_COMMENT = /governed comment edge .* is removed only with its comment/;

/** Scans (sequential and index) of `nodes` and `memories` made by this transaction so far. */
const scans = async (tx: { $queryRawUnsafe: <T>(q: string) => Promise<T> }) =>
  (await tx.$queryRawUnsafe<{ n: number; m: number }[]>(
    `SELECT coalesce(sum(seq_scan + idx_scan) FILTER (WHERE relname = 'nodes'), 0)::int AS n,
            coalesce(sum(seq_scan + idx_scan) FILTER (WHERE relname = 'memories'), 0)::int AS m
       FROM pg_stat_xact_user_tables WHERE schemaname = current_schema() AND relname IN ('nodes', 'memories')`,
  ))[0];

/**
 * Run `work` in a transaction that is rolled back, with the node-mark delete trigger off: it reads `nodes` for its own purpose on
 * every edge delete (2 scans a row), which would hide what this pin is about, the governed-comment trigger's own lookups.
 * The ALTER takes a table lock until the rollback; each test file runs against its own database clone, so no other writer waits on it.
 */
async function measured(work: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<void>) {
  const result = { nodes: 0, memories: 0 };
  const rollback = new Error('rolled back on purpose');
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE edges DISABLE TRIGGER node_edge_mark_delete');
    const before = await scans(tx);
    await work(tx);
    const after = await scans(tx);
    result.nodes = after.n - before.n;
    result.memories = after.m - before.m;
    throw rollback;
  }).catch((e) => { if (e !== rollback) throw e; });
  return result;
}

/** Delete the edge and report how many scans of nodes and memories the delete made. */
const scansOfDeleting = (edgeId: string) => measured(async (tx) => { await tx.edge.delete({ where: { id: edgeId } }); });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Edge Del Org', urn: 'edgedel.example' } });
  admin = await db.user.create({ data: { githubId: 683501, githubUsername: 'ed-admin', handle: 'ed-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'edge-del' }, as());
  await seedRootNode(db, memory.id, 'edge-del');
});

describe('an edge that is not a comment edge is deleted without reading nodes or memories (#6835)', () => {
  it('an ordinary edge (governed_kind NULL)', async () => {
    const a = await node('a'); const b = await node('b');
    const edge = await db.edge.create({ data: { id: generateId(), memoryId: memory.id, sourceId: a.id, targetId: b.id, loc: 'e:plain', name: 'x' } });
    expect(edge.governedKind).toBeNull();
    expect(await scansOfDeleting(edge.id)).toEqual({ nodes: 0, memories: 0 });
  });

  // Pins current behavior, not the regression: it also passes against main's function (run recorded on the PR). The header's
  // "ordinary edge or INCLUDE edge" rule names INCLUDE, so this keeps that half from regressing.
  it('an INCLUDE edge', async () => {
    const a = await node('a'); const b = await node('b');
    const edge = await db.edge.create({ data: { id: generateId(), memoryId: memory.id, sourceId: a.id, targetId: b.id, loc: 'inc:a-b', name: 'includes', governedKind: 'INCLUDE' } });
    expect(await scansOfDeleting(edge.id)).toEqual({ nodes: 0, memories: 0 });
  });

  it('many ordinary edges in one statement', async () => {
    const hub = await node('hub');
    const spokes = await Promise.all(Array.from({ length: 12 }, (_, i) => node(`s${i}`)));
    await db.edge.createMany({ data: spokes.map((s, i) => ({ id: generateId(), memoryId: memory.id, sourceId: hub.id, targetId: s.id, loc: `e:${i}`, name: 'x' })) });
    expect(await measured(async (tx) => {
      expect(await tx.edge.deleteMany({ where: { sourceId: hub.id } })).toEqual({ count: 12 });
    })).toEqual({ nodes: 0, memories: 0 });
  });
});

describe('a comment edge keeps its rule (cor:dmo:110:04)', () => {
  it('a top-level comment\'s anchor edge is refused while the comment and its memory exist', async () => {
    const target = await node('t');
    const c = await M.createComment(null, { targetRef: target.id, body: 'hi' }, as());
    const anchor = await db.edge.findFirstOrThrow({ where: { sourceId: c.id, governedKind: 'COMMENT_ANCHOR' } });
    await expect(db.edge.delete({ where: { id: anchor.id } })).rejects.toThrow(REMOVED_WITH_COMMENT);
    expect(await db.edge.count({ where: { id: anchor.id } })).toBe(1);
  });

  it('a reply\'s edge is refused while the reply and its memory exist', async () => {
    const target = await node('t');
    const root = await M.createComment(null, { targetRef: target.id, body: 'hi' }, as());
    const reply = await M.replyToComment(null, { commentRef: root.id, body: 'and again' }, as());
    const edge = await db.edge.findFirstOrThrow({ where: { sourceId: reply.id } });
    expect(edge.governedKind).toBe('COMMENT_REPLY');
    await expect(db.edge.delete({ where: { id: edge.id } })).rejects.toThrow(REMOVED_WITH_COMMENT);
    expect(await db.edge.count({ where: { id: edge.id } })).toBe(1);
  });

  it('the edges go with the comment node: deleting the node is allowed (anchor and reply)', async () => {
    const target = await node('t');
    const root = await M.createComment(null, { targetRef: target.id, body: 'hi' }, as());
    const reply = await M.replyToComment(null, { commentRef: root.id, body: 'and again' }, as());
    await db.node.delete({ where: { id: reply.id } });
    expect(await db.edge.count({ where: { sourceId: reply.id } })).toBe(0);
    await db.node.delete({ where: { id: root.id } });
    expect(await db.edge.count({ where: { sourceId: root.id } })).toBe(0);
  });

  it('a memory purge deletes a comment edge along with its nodes (whole-memory path; node-gone-only is the test above)', async () => {
    const target = await node('t');
    const c = await M.createComment(null, { targetRef: target.id, body: 'hi' }, as());
    expect(await db.edge.count({ where: { sourceId: c.id } })).toBe(1);
    // The purge path itself: one DELETE of the memory row, whose foreign keys remove the nodes and edges. A memory gone with its node
    // present cannot be built (the node's foreign key cascades), so only the whole purge and the node-only delete above exist.
    await db.$executeRawUnsafe(`DELETE FROM memories WHERE id = $1`, memory.id);
    expect(await db.edge.count({ where: { memoryId: memory.id } })).toBe(0);
    expect(await db.node.count({ where: { memoryId: memory.id } })).toBe(0);
  });
});
