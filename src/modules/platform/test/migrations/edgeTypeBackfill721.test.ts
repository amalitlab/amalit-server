/**
 * hadron-server#721 slice 2 (cor:dmo:060:03, QIC B): the backfill sets `type = 'next'` on the edges that ROUTE today and touches nothing else.
 * Pins 1 (priority from the name index), 4 (authored loc kept), 6 (routing named, loc-derived and indexed edges convert; a no-change pin for
 * everything else), 7 (no revision) and 8 (the edge-set marker moves). The migration SQL is run verbatim over seeded rows, and a parity table
 * pins it against the runtime definition (`isRoutingEdgeName`, `routingNameOf`, `routingNameIndex`) so the two cannot disagree
 * (hrn:node:hadronmemory.com:dev:findings:migration-and-runtime-validator-must-be-one-definition).
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { readEdgeSetMarks } from '../../../core/lib/edgeSetMark.js';
import { isRoutingEdgeName, routingNameIndex } from '../../../core/lib/edgeType.js';
import { routingNameOf } from '../../lib/runner/selectNextEdge.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const MIGRATION = read('migrations/20261221130000_edge_type_backfill/migration.sql');
const REVERSE = read('edge-type-backfill-reverse.sql');

let pg: Client;
let memoryId: string;
const node = async (loc: string) => (await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc } })).id;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Backfill', urn: 'edgebackfill721.example' } });
  memoryId = (await db.memory.create({ data: { name: 'M', urn: 'edgebackfill721.example:m', class: 'knowledge', organizationId: org.id } })).id;
});

interface Seed { name: string | null; loc?: string; middle?: string; priority?: number; type?: string; authored?: boolean; deleted?: boolean }
let seq = 0;
/** One edge from `src` (a fresh node, loc `s<n>`) to a fresh target; the loc is `<src>:<middle>:<target>` unless given whole. */
async function seed(s: Seed, srcId?: string): Promise<{ id: string; sourceId: string; srcLoc: string }> {
  const n = ++seq;
  const srcLoc = `s${n}`;
  const sourceId = srcId ?? (await node(srcLoc));
  const targetLoc = `t${n}`;
  const targetId = await node(targetLoc);
  const edge = await db.edge.create({
    data: {
      id: generateId(), memoryId, sourceId, targetId, name: s.name,
      loc: s.loc ?? `${srcLoc}:${s.middle ?? s.name ?? 'rel'}:${targetLoc}`,
      locAuthored: s.authored ?? false, priority: s.priority ?? 0, ...(s.type ? { type: s.type } : {}),
      ...(s.deleted ? { deletedAt: new Date() } : {}),
    },
  });
  return { id: edge.id, sourceId, srcLoc };
}
const row = (id: string) => db.edge.findUniqueOrThrow({ where: { id } });
const migrate = async () => { await pg.query(MIGRATION); };
const revisions = (nodeId: string) => db.nodeRevision.count({ where: { nodeId } });

describe('#721 slice 2 backfill: the edges that route today become type next (pin 6)', () => {
  it('a named routing edge, a loc-derived one (no name) and a next.<n>.<label> one convert; name, loc and locAuthored are untouched', async () => {
    const named = await seed({ name: 'next' });
    const derived = await seed({ name: null, middle: 'next' }); // the loc-derived fallback: the first atom after the source loc
    const labelled = await seed({ name: 'next.2.high-confidence' });
    const authored = await seed({ name: 'next.3', authored: true, loc: 'my:own:loc' });
    const before = await Promise.all([named, derived, labelled, authored].map((e) => row(e.id)));
    await migrate();
    const after = await Promise.all([named, derived, labelled, authored].map((e) => row(e.id)));
    for (const [i, e] of after.entries()) {
      expect(e.type).toBe('next');
      expect({ name: e.name, loc: e.loc, locAuthored: e.locAuthored }).toEqual({ name: before[i]!.name, loc: before[i]!.loc, locAuthored: before[i]!.locAuthored });
    }
  });

  it('an unnamed edge whose loc does not start with its source loc routes on the first atom of the whole loc, as routingNameOf does', async () => {
    const e = await seed({ name: null, loc: 'next:elsewhere' });
    await migrate();
    expect((await row(e.id)).type).toBe('next');
  });

  it('a soft-deleted routing edge converts too (a restore must not bring back a stale default)', async () => {
    const e = await seed({ name: 'next.1', deleted: true });
    await migrate();
    expect((await row(e.id)).type).toBe('next');
  });

  it('no-change pin: routes-to, depends_on, prose, next-step, nextish, Next and an unnamed rel edge keep relation, their name, loc and priority', async () => {
    const names = ['routes-to', 'depends_on', 'the next one', 'next-step', 'nextish', 'Next', 'next_2', null];
    const edges = await Promise.all(names.map((name, i) => seed({ name, priority: i })));
    const before = await Promise.all(edges.map((e) => row(e.id)));
    await migrate();
    const after = await Promise.all(edges.map((e) => row(e.id)));
    expect(after.map((e) => e.type)).toEqual(names.map(() => 'relation'));
    expect(after.map((e) => [e.name, e.loc, e.priority, e.updatedAt])).toEqual(before.map((e) => [e.name, e.loc, e.priority, e.updatedAt]));
  });

  it('an edge that already carries an explicit type keeps it, even when its name routes (an explicit type wins)', async () => {
    const e = await seed({ name: 'next.2', type: 'depends_on' });
    const already = await seed({ name: 'next.4', type: 'next', priority: 0 });
    await migrate();
    expect(await row(e.id)).toMatchObject({ type: 'depends_on', priority: 0 });
    expect(await row(already.id)).toMatchObject({ type: 'next', priority: 0 }); // not an edge this run converted: its priority is left alone
  });

  it('a governed (comment) edge keeps relation and is not rewritten (edges_governed_immutable would refuse it)', async () => {
    const g = await seed({ name: 'next' });
    await pg.query(`ALTER TABLE edges DISABLE TRIGGER USER`);
    try {
      await pg.query(`UPDATE edges SET governed_kind = 'COMMENT_REPLY' WHERE id = $1`, [g.id]);
    } finally { await pg.query(`ALTER TABLE edges ENABLE TRIGGER USER`); }
    try {
      await migrate();
      expect((await row(g.id)).type).toBe('relation');
    } finally {
      // The row is not a real comment edge: unflag it so cleanDb can remove it (the immutability trigger refuses otherwise).
      await pg.query(`ALTER TABLE edges DISABLE TRIGGER USER`);
      try { await pg.query(`UPDATE edges SET governed_kind = NULL WHERE id = $1`, [g.id]); } finally { await pg.query(`ALTER TABLE edges ENABLE TRIGGER USER`); }
    }
  });

  it('is idempotent: a second run changes nothing', async () => {
    const e = await seed({ name: 'next.5' });
    await migrate();
    const once = await row(e.id);
    await migrate();
    expect(await row(e.id)).toEqual(once);
  });
});

describe('#721 slice 2 backfill: priority takes the name index only where it was 0 (pin 1)', () => {
  it('next.2 and next.10.x take 2 and 10; next and next.a (no numeric index) stay 0; a priority already 3 stays 3', async () => {
    const cases: Array<[string, number, number]> = [['next', 0, 0], ['next.2', 0, 2], ['next.10.x', 0, 10], ['next.a', 0, 0], ['next.1', 3, 3], ['next.', 0, 0], ['next..5', 0, 0], ['next.007', 0, 7]];
    const edges = await Promise.all(cases.map(([name, priority]) => seed({ name, priority })));
    await migrate();
    expect((await Promise.all(edges.map((e) => row(e.id)))).map((e) => [e.name, e.priority])).toEqual(cases.map(([name, , want]) => [name, want]));
  });

  it('an unnamed edge takes the index of its loc-derived routing name, as the runner orders it today', async () => {
    const e = await seed({ name: null, middle: 'next.4.x' });
    await migrate();
    expect(await row(e.id)).toMatchObject({ type: 'next', priority: 4 });
  });

  it('an index past the Int range or with a huge digit run is left at 0 rather than overflowing the column', async () => {
    const big = await seed({ name: 'next.2147483648' });
    const ok = await seed({ name: 'next.2147483647' });
    const huge = await seed({ name: `next.${'9'.repeat(400)}` });
    const padded = await seed({ name: `next.${'0'.repeat(40)}5` });
    await migrate();
    expect((await row(big.id)).priority).toBe(0);
    expect((await row(ok.id)).priority).toBe(2147483647);
    expect((await row(huge.id)).priority).toBe(0);
    expect((await row(padded.id)).priority).toBe(5);
    for (const e of [big, ok, huge, padded]) expect((await row(e.id)).type).toBe('next');
  });
});

describe('#721 slice 2 backfill: no revision, and the edge-set marker moves (pins 7, 8)', () => {
  it('every converted source keeps its revision count and gains an edge-set marker move; an untouched source does not', async () => {
    const conv = await seed({ name: 'next.1' });
    const plain = await seed({ name: 'routes-to' });
    const revs = [await revisions(conv.sourceId), await revisions(plain.sourceId)];
    const marks = await readEdgeSetMarks(db, [conv.sourceId, plain.sourceId]);
    await migrate();
    const after = await readEdgeSetMarks(db, [conv.sourceId, plain.sourceId]);
    expect([await revisions(conv.sourceId), await revisions(plain.sourceId)]).toEqual(revs);
    expect(after.get(conv.sourceId)).toBe((marks.get(conv.sourceId) ?? 0) + 1);
    expect(after.get(plain.sourceId) ?? 0).toBe(marks.get(plain.sourceId) ?? 0);
  });
});

describe('#721 slice 2 backfill: parity with the runtime definition (one definition, pinned both ways)', () => {
  const names: Array<string | null> = ['next', 'next.', 'next.1', 'next.2.x', 'next.10.y', 'next.a', 'next.-1', 'next.1e3', 'next..5', 'next.007', 'nextish', 'Next', 'next-step', 'next_1', '', null, 'prev', 'next.2147483648', ' next', 'next '];
  it('over the same inputs the migration and the runtime agree on routes? and on the index', async () => {
    const seeded: Array<{ id: string; name: string | null; loc: string; srcLoc: string }> = [];
    for (const name of names) {
      const e = await seed({ name });
      const r = await row(e.id);
      seeded.push({ id: e.id, name: r.name, loc: r.loc, srcLoc: e.srcLoc });
    }
    await migrate();
    for (const s of seeded) {
      const after = await row(s.id);
      const routing = routingNameOf({ name: s.name, loc: s.loc }, s.srcLoc);
      const routes = isRoutingEdgeName(routing);
      const idx = routingNameIndex(routing);
      expect([s.name, after.type]).toEqual([s.name, routes ? 'next' : 'relation']);
      expect([s.name, after.priority]).toEqual([s.name, routes && idx != null ? idx : 0]);
    }
  });
});

describe('#721 slice 2 rollback: the reverse statement re-derives the set (names are preserved)', () => {
  it('sets type back to relation exactly where type is next and the routing name still matches; an explicit next on another name stays', async () => {
    const routed = await seed({ name: 'next.2' });
    const explicit = await seed({ name: 'goes-next', type: 'next' }); // a slice-1 writer's explicit type: the name does not route
    await migrate();
    expect((await row(routed.id)).type).toBe('next');
    await pg.query(REVERSE);
    expect((await row(routed.id)).type).toBe('relation');
    expect((await row(explicit.id)).type).toBe('next');
  });
});
