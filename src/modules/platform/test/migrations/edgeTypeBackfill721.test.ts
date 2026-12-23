/**
 * hadron-server#721 slice 2 (cor:dmo:060:03, QIC B): the backfill sets `type = 'next'` on the edges that ROUTE today and touches nothing else.
 * Pins 1 (the runner's firing order is unchanged: priority is never written, ruling A on #721), 4 (authored loc kept), 6 (routing named, loc-derived and indexed edges convert; a no-change pin for
 * everything else), 7 (no revision) and 8 (the edge-set marker moves). The migration SQL is run verbatim over seeded rows, and a parity table
 * pins it against the runtime definition (`isRoutingEdgeName`, `routingNameOf`) so the two cannot disagree
 * (hrn:node:hadronmemory.com:dev:findings:migration-and-runtime-validator-must-be-one-definition).
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { readEdgeSetMarks } from '../../../core/lib/edgeSetMark.js';
import { isRoutingEdgeName } from '../../../core/lib/edgeType.js';
import { routingNameOf, selectNextEdge } from '../../lib/runner/selectNextEdge.js';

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

describe('#721 slice 2 backfill: priority is never touched, and the runner fires the same edges in the same order (pin 1, ruling A)', () => {
  it('next, next.2, next.10.x, next.a and an edge with priority 3 keep their priority and their firing order through selectNextEdge', async () => {
    const srcLoc = 'ord';
    const sourceId = await node(srcLoc);
    const names: Array<[string, number]> = [['next', 0], ['next.2', 0], ['next.10.x', 0], ['next.a', 0], ['next.1', 3], ['next.', 0], ['next.0', 0]];
    const ids: string[] = [];
    for (const [name, priority] of names) ids.push((await seed({ name, priority, loc: `${srcLoc}:${name}:${name.length}x${ids.length}` }, sourceId)).id);
    const sourceNode = await db.node.findUniqueOrThrow({ where: { id: sourceId } });
    /** The edges in the order the runner fires them: take the selection, tombstone it, take the next. */
    const firingOrder = async () => {
      const order: string[] = [];
      for (;;) {
        const pick = await selectNextEdge(db as never, { sourceNode: sourceNode as never, view: {} });
        if (!pick) return order;
        order.push(pick.edgeName);
        await db.edge.update({ where: { id: pick.edgeId }, data: { deletedAt: new Date() } });
      }
    };
    const restore = () => db.edge.updateMany({ where: { id: { in: ids } }, data: { deletedAt: null } });
    const before = await firingOrder();
    await restore();
    expect(before).toHaveLength(names.length);
    await migrate();
    const after = await firingOrder();
    expect(after).toEqual(before); // the order the runner fires is unchanged
    await restore();
    expect((await Promise.all(ids.map((id) => row(id)))).map((e) => [e.name, e.type, e.priority])).toEqual(names.map(([name, priority]) => [name, 'next', priority]));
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
  it('over the same inputs the migration and the runtime agree on whether an edge routes', async () => {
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
      expect([s.name, after.type]).toEqual([s.name, routes ? 'next' : 'relation']);
      expect([s.name, after.priority]).toEqual([s.name, 0]); // priority is never touched
    }
  });
});

describe('#721 slice 2 backfill: an empty or missing name falls back to the loc, never the other way (BLIND P3 of #7746)', () => {
  it('name "" with a routing loc segment and null with next.2 convert; "" with a plain segment does not', async () => {
    const emptyRouting = await seed({ name: '', middle: 'next' });
    const nullRouting = await seed({ name: null, middle: 'next.2' });
    const emptyPlain = await seed({ name: '', middle: 'uses' });
    await migrate();
    expect([(await row(emptyRouting.id)).type, (await row(nullRouting.id)).type, (await row(emptyPlain.id)).type]).toEqual(['next', 'next', 'relation']);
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
