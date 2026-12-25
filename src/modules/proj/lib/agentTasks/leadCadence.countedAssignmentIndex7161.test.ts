/**
 * #7161 — the lead-cadence clock reads each lead's newest COUNTED assignment (`task.assigned` / `task.reassigned` with
 * `actor_worker_id` = the lead) once per App and once more per lead on every 60 s stall pass. On main that was a Prisma
 * `groupBy` that no index served: a parallel sequential scan of all of `agent_team_events`, 1 + N times a pass (measured on
 * #7161). It now reads one row per lead from the top of `agent_team_events_counted_assignment_idx`, a partial index that
 * Prisma's schema language can't model (post-push.sql and migration 20261218060000).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { COUNTED_ASSIGNMENT_EVENT_TYPES, lastCountedAssignments } from './leadCadence.js';

const INDEX = 'agent_team_events_counted_assignment_idx';
const NOW = new Date('2026-12-18T06:00:00.000Z');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000);

let appId: string;
let otherAppId: string;
/** Worker ids by name: an event's actor must be a live worker (#1162's reference fence). */
const w: Record<string, string> = {};

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'lc-org', urn: `lc-${suffix}.com` } });
  const user = await db.user.create({ data: { id: generateId(), githubId: 71_610_000 + Math.floor(Math.random() * 10_000), githubUsername: `lc-${suffix}`, roles: ['READER'] } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer`, visibility: 'ORGANIZATION' } });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } })).id;
  otherAppId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } })).id;
  const names = ['A', 'B', 'C', 'D', 'E', 'F', ...Array.from({ length: 20 }, (_, i) => `w${i}`)];
  for (const name of names) {
    w[name] = (await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: user.id },
      select: { id: true },
    })).id;
  }
});

// The read test's ANALYZE writes the table's row estimate in place, which a rollback does not undo; analyse the emptied
// table again so later files in this worker database do not plan with this file's fixture size.
afterAll(async () => {
  await cleanDb(db);
  await db.$executeRawUnsafe('ANALYZE agent_team_events');
});

const ev = (app: string, type: string, actor: string | null, minutesAgo: number) =>
  db.agentTeamEvent.create({ data: { appId: app, type, actorWorkerId: actor && w[actor], payload: {}, createdAt: at(minutesAgo) } });
const ids = (names: string[]) => names.map((n) => w[n]);
/** Results keyed back to the fixture's names, so a failure reads as A, B, … */
const named = (m: Map<string, Date>) => new Map([...m].map(([id, d]) => [Object.keys(w).find((n) => w[n] === id) ?? id, d]));

/** main's statement, kept here as the reference the new read must agree with. */
async function reference(app: string, workerIds: string[]): Promise<Map<string, Date>> {
  const rows = await db.agentTeamEvent.groupBy({
    by: ['actorWorkerId'],
    where: { appId: app, actorWorkerId: { in: workerIds }, type: { in: [...COUNTED_ASSIGNMENT_EVENT_TYPES] } },
    _max: { createdAt: true },
  });
  return new Map(rows.filter((r) => r.actorWorkerId && r._max.createdAt).map((r) => [r.actorWorkerId as string, r._max.createdAt as Date]));
}

describe('#7161 the index on counted assignments', () => {
  it('exists and is valid, with this exact shape', async () => {
    const rows = await db.$queryRaw<{ def: string; valid: boolean }[]>(Prisma.sql`
      SELECT pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass(${INDEX})`);
    expect(rows).toEqual([{
      def: `CREATE INDEX ${INDEX} ON public.agent_team_events USING btree (actor_worker_id, app_id, created_at) WHERE (type = ANY (ARRAY['task.assigned'::text, 'task.reassigned'::text]))`,
      valid: true,
    }]);
  });

  it('holds exactly the counted types', () => {
    // The index predicate above and the statement's inline list are both written from this list; a new counted type
    // changes all three or the read test below finds the index unusable.
    expect([...COUNTED_ASSIGNMENT_EVENT_TYPES]).toEqual(['task.assigned', 'task.reassigned']);
  });
});

describe('#7161 same answer as main', () => {
  it('agrees with the groupBy for every shape of lead', async () => {
    // A: assigned, then reassigned later; the newest counted event wins whatever its type.
    await ev(appId, 'task.assigned', 'A', 300);
    await ev(appId, 'task.reassigned', 'A', 120);
    await ev(appId, 'task.assigned', 'A', 200);
    // B: newer events that do not count (the matcher's assignment.matched, a comment) after an older counted one.
    await ev(appId, 'task.assigned', 'B', 500);
    await ev(appId, 'assignment.matched', 'B', 10);
    await ev(appId, 'task.commented', 'B', 5);
    // C: never assigned here; assigned in another App, which must not count.
    await ev(appId, 'assignment.matched', 'C', 30);
    await ev(otherAppId, 'task.assigned', 'C', 15);
    // D: no events at all. E: two counted events at the same instant.
    await ev(appId, 'task.assigned', 'E', 60);
    await ev(appId, 'task.reassigned', 'E', 60);
    // Events by nobody, and by a worker that is not asked about.
    await ev(appId, 'task.assigned', null, 1);
    await ev(appId, 'task.assigned', 'F', 2);

    for (const asked of [['A', 'B', 'C', 'D', 'E'], ['A'], ['D'], ['C'], ['A', 'A', 'B'], []]) {
      const got = named(await lastCountedAssignments(db, appId, ids(asked)));
      expect(got, asked.join(',')).toEqual(named(await reference(appId, ids(asked))));
    }
    expect(named(await lastCountedAssignments(db, appId, ids(['A', 'B', 'C', 'E'])))).toEqual(new Map([['A', at(120)], ['B', at(500)], ['E', at(60)]]));
    expect(named(await lastCountedAssignments(db, otherAppId, ids(['C'])))).toEqual(new Map([['C', at(15)]]));
  });
});

type Reads = { seqRows: number; tableRows: number; indexScans: number; indexRows: number };

/**
 * What this transaction has read of agent_team_events so far: rows read by sequential scans, table rows fetched through
 * any index, and this index's scans and entries.
 */
async function reads(tx: Prisma.TransactionClient): Promise<Reads> {
  const [r] = await tx.$queryRaw<{ seqRows: bigint; tableRows: bigint | null; indexScans: bigint | null; indexRows: bigint | null }[]>(Prisma.sql`
    SELECT t.seq_tup_read AS "seqRows", t.idx_tup_fetch AS "tableRows",
           pg_stat_get_xact_numscans(to_regclass(${INDEX})) AS "indexScans",
           pg_stat_get_xact_tuples_returned(to_regclass(${INDEX})) AS "indexRows"
    FROM pg_stat_xact_user_tables t
    WHERE t.relname = 'agent_team_events'`);
  return { seqRows: Number(r.seqRows), tableRows: Number(r.tableRows ?? 0), indexScans: Number(r.indexScans ?? 0), indexRows: Number(r.indexRows ?? 0) };
}

describe('#7161 the read, with statistics', () => {
  /**
   * The read as the pass makes it, planned with statistics of a fixture shaped like production's table (#7161: most rows
   * in one App, a fifth of them counted, a few busy assigners), not on an empty table. Nothing is priced out: the
   * planner chooses. Parallel workers are off only so that their reads land in this transaction's counters. Each lead
   * must be one probe of the partial index that reads at most one entry, so the read costs the same whether a lead
   * assigned a minute ago, a week ago or never.
   */
  it('reads at most one row per lead, through the index', async () => {
    class Rollback extends Error {}
    let before: Reads | undefined;
    let after: Reads | undefined;
    let got: Map<string, Date> | undefined;
    await db.$transaction(async (tx) => {
      // 40,000 events: 36,000 in the App, 4,000 in another; 20 actors; two in ten counted, one of each type.
      await tx.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, actor_worker_id, payload, created_at)
        SELECT 'lc7161-' || g,
               CASE WHEN g % 10 = 0 THEN ${otherAppId} ELSE ${appId} END,
               CASE WHEN g % 10 = 3 THEN 'task.assigned' WHEN g % 10 = 7 THEN 'task.reassigned' ELSE 'task.commented' END,
               (${ids(Array.from({ length: 20 }, (_, i) => `w${i}`))}::text[])[1 + g % 20],
               '{}'::jsonb,
               ${at(0)}::timestamp - make_interval(secs => g)
        FROM generate_series(1, 40000) AS g`;
      await tx.$executeRawUnsafe('ANALYZE agent_team_events');
      await tx.$executeRawUnsafe('SET LOCAL max_parallel_workers_per_gather = 0');
      // A generic plan, as a connection's cached statement may get after its fifth run: it is made without the bound
      // values, so only a `type` condition written in the SQL can prove the index predicate.
      await tx.$executeRawUnsafe('SET LOCAL plan_cache_mode = force_generic_plan');
      before = await reads(tx);
      // w3 and w7 assign often (2,000 counted events each, all of their events), w5 never assigns, F has no events.
      got = named(await lastCountedAssignments(tx as never, appId, ids(['w3', 'w7', 'w5', 'F'])));
      after = await reads(tx);
      throw new Rollback();
    }, { timeout: 30_000 }).catch((err) => { if (!(err instanceof Rollback)) throw err; });

    const b = before as Reads;
    const a = after as Reads;
    expect([...(got as Map<string, Date>).keys()].sort()).toEqual(['w3', 'w7']);
    // No row read by a sequential scan, and at most one table row per lead through any index (an index-only scan still
    // visits the table for rows this transaction wrote, which the visibility map does not yet mark). main read the
    // App's rows through another index here, 8,000 of them, and production's 800,000 by a sequential scan (#7161).
    expect(a.seqRows - b.seqRows, 'rows read by a sequential scan').toBe(0);
    expect(a.tableRows - b.tableRows, 'table rows fetched through an index').toBeLessThanOrEqual(4);
    expect(a.indexScans - b.indexScans, 'probes of the counted-assignment index').toBe(4);
    expect(a.indexRows - b.indexRows, 'entries read from it').toBeLessThanOrEqual(4);
  }, 40_000);
});
