/**
 * The hold path reads each live worker's closed-episode watermark, `max(e.ended_at)` over `LEFT JOIN wake_ceiling_episodes e
 * ON e.worker_id = w.id AND e.ended_at IS NOT NULL`, in ONE statement per batch (`holdBatch`, wakeLimitAlarms.ts; it was a
 * per-worker lookup in `holdOne`, #8438). The table had `(app_id, ended_at)`, the unique `event_id` and a
 * PARTIAL unique `(worker_id) WHERE ended_at IS NULL`, which cannot serve a closed-episode lookup. `(worker_id, ended_at)`
 * does.
 *
 * Fixture: 300 workers with 50 closed episodes each (15,000 closed rows) and one open episode per worker, in one App,
 * analysed. The plan is read from `EXPLAIN` of the PRODUCTION statement itself: its text is cut out of wakeLimitAlarms.ts at
 * test time (so it cannot drift from a copy held here, and a change to its shape fails loudly), prepared with bound
 * parameters and planned as Prisma's unnamed statements are (a custom plan, the values known). Sequential scans, hash joins
 * and merge joins are switched off for that one plan: on this 15,000-row fixture the planner left to itself joins the 25
 * workers to a bitmap scan of the (app_id, ended_at) index, which says nothing about the new index. So the pin asks "can the
 * planner serve this statement from the worker index", not "does it prefer it at this size".
 * It does NOT see the column order: an index on `(ended_at, worker_id)` would also satisfy it, and the definition pin below owns that.
 *
 * Which layer owns what: this file pins the schema the test database holds (prisma push plus the invariants file). It does
 * not run the migration. The production path, `prisma migrate deploy`, is owned by CI's Migration Replay workflow
 * (.github/workflows/migration-replay.yml), which replays every migration from an empty database and compares its catalog
 * with this one: a migration that drops or alters this index shows as drift there. The single-statement guard below is the
 * one property of the migration file that replay cannot name for a reader, so it is pinned here as text.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { WAKE_CEILING_BATCH_SIZE } from './wakeLimitAlarms.js';

const INDEX = 'wake_ceiling_episodes_worker_id_ended_at_idx';
const MIGRATION = new URL('../../../../../prisma/migrations/20261224200000_wake_ceiling_worker_ended_idx/migration.sql', import.meta.url);
const WORKERS = 300;
const CLOSED_PER_WORKER = 50;
const SOURCE = new URL('./wakeLimitAlarms.ts', import.meta.url);

/**
 * The watermark statement of `holdBatch`, as `$1 ... $3` SQL, cut out of the production file: the template literal that
 * follows `const closed = await tx.$queryRaw`. Its three interpolations must be, in order, nowNaive, quietMs and live.
 */
function productionWatermarkSql(): string {
  const source = readFileSync(SOURCE, 'utf8');
  const start = source.indexOf('const closed = await tx.$queryRaw');
  expect(start, 'the watermark statement is no longer where this test looks for it').toBeGreaterThan(-1);
  const open = source.indexOf('`', start);
  const close = source.indexOf('`', open + 1);
  const names: string[] = [];
  const sql = source.slice(open + 1, close).replace(/\$\{([^}]*)\}/g, (_m, name: string) => { names.push(name.trim()); return `$${names.length}`; });
  expect(names).toEqual(['nowNaive', 'quietMs', 'live']);
  expect(sql).toContain('LEFT JOIN wake_ceiling_episodes e ON e.worker_id = w.id AND e.ended_at IS NOT NULL');
  return sql;
}

let appId: string;
let workerId: string;
let batchIds: string[];

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'wci-org', urn: `wci-org-${suffix}.com` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  appId = app.id;
  const ids = Array.from({ length: WORKERS }, () => generateId());
  await db.worker.createMany({
    data: ids.map((id, i) => ({ ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId: agent.id, name: `W${i}`, slug: `w${i}` })),
  });
  workerId = ids[0]!;
  batchIds = ids.slice(0, WAKE_CEILING_BATCH_SIZE);
  // Closed episodes: last_held_at >= held_since and ended_at >= last_held_at hold by construction.
  await db.$executeRaw`
    INSERT INTO wake_ceiling_episodes (id, app_id, worker_id, held_since, last_held_at, ended_at)
    SELECT 'wci-' || w.id || '-' || n, ${appId}, w.id,
           timestamp '2026-01-01' + n * interval '1 hour',
           timestamp '2026-01-01' + n * interval '1 hour' + interval '5 minutes',
           timestamp '2026-01-01' + n * interval '1 hour' + interval '20 minutes'
      FROM workers w CROSS JOIN generate_series(1, ${CLOSED_PER_WORKER}) AS n
     WHERE w.app_id = ${appId}`;
  // One open episode per worker (the partial unique index allows exactly one), which the closed-only predicate must skip.
  await db.$executeRaw`
    INSERT INTO wake_ceiling_episodes (id, app_id, worker_id, held_since, last_held_at, ended_at)
    SELECT 'wci-open-' || w.id, ${appId}, w.id, timestamp '2027-01-01', timestamp '2027-01-01' + interval '5 minutes', NULL
      FROM workers w WHERE w.app_id = ${appId}`;
  await db.$executeRawUnsafe('ANALYZE wake_ceiling_episodes');
});

describe('wake_ceiling_episodes (worker_id, ended_at)', () => {
  it('the fixture holds the stated closed and open episodes', async () => {
    const [row] = await db.$queryRaw<{ closed: bigint; open: bigint }[]>`
      SELECT count(*) FILTER (WHERE ended_at IS NOT NULL) AS closed, count(*) FILTER (WHERE ended_at IS NULL) AS open
      FROM wake_ceiling_episodes`;
    expect(Number(row!.closed)).toBe(WORKERS * CLOSED_PER_WORKER);
    expect(Number(row!.open)).toBe(WORKERS);
  });

  it('the index exists with exactly this definition, valid and ready', async () => {
    const [row] = await db.$queryRaw<{ def: string | null; schema: string; valid: boolean | null; ready: boolean | null }[]>`
      SELECT pg_get_indexdef(c.oid) AS def, current_schema() AS schema, i.indisvalid AS valid, i.indisready AS ready
      FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relname = ${INDEX} AND c.relnamespace = current_schema()::regnamespace`;
    expect(row, 'the index is absent').toBeDefined();
    expect(row!.def).toBe(`CREATE INDEX ${INDEX} ON ${row!.schema}.wake_ceiling_episodes USING btree (worker_id, ended_at)`);
    // A failed CONCURRENTLY build leaves the name behind INVALID. In THIS database (built by prisma push and the invariants
    // file, never CONCURRENTLY) both flags are always true, so these two lines guard only a future change in how the test
    // database is built; the invalid-index case itself belongs to the production migration's own check.
    expect(row!.valid).toBe(true);
    expect(row!.ready).toBe(true);
  });

  it('the production watermark statement is planned on that index, with bound parameters and the joins that can use it', async () => {
    const sql = productionWatermarkSql();
    // A prepared statement belongs to the session, not the transaction: a unique name, so a rerun on this pooled connection never meets 42P05.
    const name = `wake_ceiling_wm_${generateId().slice(-12).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`;
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL plan_cache_mode = force_custom_plan');
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_hashjoin = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_mergejoin = off');
      await tx.$executeRawUnsafe(`PREPARE ${name}(text, double precision, text[]) AS ${sql}`);
      try {
        // EXECUTE takes no bind parameters of its own (a utility statement), so the values go in as bound arguments of set_config
        // and are read back inside the EXECUTE: nothing is interpolated into the SQL text.
        await tx.$queryRaw`SELECT set_config('wci.now', ${'2026-01-04 00:00:00'}, true), set_config('wci.quiet', ${'60000'}, true), set_config('wci.ids', ${batchIds.join(',')}, true)`;
        const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': unknown }[]>(
          `EXPLAIN (FORMAT JSON) EXECUTE ${name}(current_setting('wci.now'), current_setting('wci.quiet')::double precision, string_to_array(current_setting('wci.ids'), ','))`,
        );
        return JSON.stringify(rows[0]!['QUERY PLAN']);
      } finally {
        // Best effort: after a failed EXPLAIN the transaction is aborted and this refuses too, which the unique name makes harmless.
        await tx.$executeRawUnsafe(`DEALLOCATE ${name}`).catch(() => undefined);
      }
    });
    expect(plan).toContain(`"Index Name":"${INDEX}"`);
    expect(plan).not.toContain('"Node Type":"Seq Scan"');
  });

  it('the watermark answers the last closed episode of a worker', async () => {
    // Text, not a JS Date: the column is `timestamp` (no zone), and the answer must not depend on the zone of the test host.
    // (The open episode, ended_at NULL, is skipped by max() on its own; the IS NOT NULL predicate is there for the index, not for this answer.)
    const [row] = await db.$queryRaw<{ last: string }[]>`
      SELECT max(ended_at)::text AS last FROM wake_ceiling_episodes WHERE worker_id = ${workerId} AND ended_at IS NOT NULL`;
    expect(row!.last).toBe('2026-01-03 02:20:00');
  });
});

describe('the migration file', () => {
  it('holds exactly one statement, CREATE INDEX CONCURRENTLY', () => {
    // `prisma migrate deploy` sends the file as one simple query, which Postgres runs as an implicit transaction when it holds
    // several statements, and CONCURRENTLY cannot run in one (SQLSTATE 25001).
    // (This strips from any `--` to the line's end, which would also eat one inside a string literal; the file holds none.)
    const sql = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    const statements = sql.split(';').map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS wake_ceiling_episodes_worker_id_ended_at_idx\s+ON wake_ceiling_episodes \(worker_id, ended_at\)$/);
  });
});
