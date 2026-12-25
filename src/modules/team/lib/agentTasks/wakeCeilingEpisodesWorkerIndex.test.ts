/**
 * The hold path judges `max(ended_at) ... WHERE worker_id = $1 AND ended_at IS NOT NULL` on wake_ceiling_episodes (the
 * watermark read in `holdBatch`, wakeLimitAlarms.ts). The table had `(app_id, ended_at)`, the unique `event_id` and a
 * PARTIAL unique `(worker_id) WHERE ended_at IS NULL`, which cannot serve a closed-episode lookup. `(worker_id, ended_at)`
 * does.
 *
 * Fixture: 300 workers with 50 closed episodes each (15,000 closed rows) and one open episode per worker, in one App,
 * analysed. The open rows keep the `ended_at IS NOT NULL` predicate meaningful. The plan is read from `EXPLAIN` of the
 * statement prepared with a bound parameter and a forced generic plan, so it cannot depend on a literal.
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

const INDEX = 'wake_ceiling_episodes_worker_id_ended_at_idx';
const MIGRATION = new URL('../../../../../prisma/migrations/20261224200000_wake_ceiling_worker_ended_idx/migration.sql', import.meta.url);
const WORKERS = 300;
const CLOSED_PER_WORKER = 50;

let appId: string;
let workerId: string;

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
    // A failed CONCURRENTLY build leaves the name behind INVALID; it would pass the definition check and serve nothing.
    expect(row!.valid).toBe(true);
    expect(row!.ready).toBe(true);
  });

  it("the closed-episode lookup is planned on that index with a bound parameter and a generic plan", async () => {
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL plan_cache_mode = force_generic_plan');
      await tx.$executeRawUnsafe(
        'PREPARE wake_ceiling_lookup(text) AS SELECT max(ended_at) AS last FROM wake_ceiling_episodes WHERE worker_id = $1 AND ended_at IS NOT NULL',
      );
      const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': unknown }[]>(`EXPLAIN (FORMAT JSON) EXECUTE wake_ceiling_lookup('${workerId}')`);
      // A prepared statement belongs to the session, not the transaction: release it so a rerun on this pooled connection can PREPARE again.
      await tx.$executeRawUnsafe('DEALLOCATE wake_ceiling_lookup');
      return JSON.stringify(rows[0]!['QUERY PLAN']);
    });
    expect(plan).toContain(`"Index Name":"${INDEX}"`);
    expect(plan).not.toContain('"Node Type":"Seq Scan"');
  });

  it('the lookup answers the last closed episode and ignores the open one', async () => {
    const [row] = await db.$queryRaw<{ last: Date }[]>`
      SELECT max(ended_at) AS last FROM wake_ceiling_episodes WHERE worker_id = ${workerId} AND ended_at IS NOT NULL`;
    expect(row!.last.toISOString()).toBe('2026-01-03T02:20:00.000Z');
  });
});

describe('the migration file', () => {
  it('holds exactly one statement, CREATE INDEX CONCURRENTLY', () => {
    // `prisma migrate deploy` sends the file as one simple query, which Postgres runs as an implicit transaction when it holds
    // several statements, and CONCURRENTLY cannot run in one (SQLSTATE 25001).
    const sql = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    const statements = sql.split(';').map((s) => s.trim()).filter(Boolean);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS wake_ceiling_episodes_worker_id_ended_at_idx\s+ON wake_ceiling_episodes \(worker_id, ended_at\)$/);
  });
});
