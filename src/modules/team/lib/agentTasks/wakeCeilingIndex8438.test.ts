/**
 * #8438 (slice A of #6572): `holdOne` judges `max(ended_at) ... WHERE worker_id = $1 AND ended_at IS NOT NULL` on
 * wake_ceiling_episodes. The table had `(app_id, ended_at)`, the unique `event_id` and a PARTIAL unique `(worker_id)
 * WHERE ended_at IS NULL`, which cannot serve a closed-episode lookup. `(worker_id, ended_at)` now does.
 *
 * Fixture: 300 workers with 50 closed episodes each, 15,000 closed rows in one App, analysed. The plan is read from
 * `EXPLAIN (FORMAT JSON)` of the same statement text `holdOne` runs.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

const INDEX = 'wake_ceiling_episodes_worker_id_ended_at_idx';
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
  const ids: string[] = [];
  for (let i = 0; i < WORKERS; i++) {
    const w = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name: `W${i}`, slug: `w${i}` },
      select: { id: true },
    });
    ids.push(w.id);
  }
  workerId = ids[0]!;
  // Closed episodes only (no open row, no event): last_held_at >= held_since and ended_at >= last_held_at hold by construction.
  await db.$executeRaw`
    INSERT INTO wake_ceiling_episodes (id, app_id, worker_id, held_since, last_held_at, ended_at)
    SELECT 'wci-' || w.id || '-' || n, ${appId}, w.id,
           timestamp '2026-01-01' + n * interval '1 hour',
           timestamp '2026-01-01' + n * interval '1 hour' + interval '5 minutes',
           timestamp '2026-01-01' + n * interval '1 hour' + interval '20 minutes'
      FROM workers w CROSS JOIN generate_series(1, ${CLOSED_PER_WORKER}) AS n
     WHERE w.app_id = ${appId}`;
  await db.$executeRawUnsafe('ANALYZE wake_ceiling_episodes');
});

describe('#8438 wake_ceiling_episodes (worker_id, ended_at)', () => {
  it('the fixture holds the stated number of closed episodes', async () => {
    const [row] = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM wake_ceiling_episodes WHERE ended_at IS NOT NULL`;
    expect(Number(row!.n)).toBe(WORKERS * CLOSED_PER_WORKER);
  });

  it('the index exists with exactly this definition', async () => {
    const [row] = await db.$queryRaw<{ def: string | null; schema: string }[]>`
      SELECT pg_get_indexdef(to_regclass(quote_ident(current_schema()) || '.' || quote_ident(${INDEX}))) AS def, current_schema() AS schema`;
    expect(row!.def).toBe(`CREATE INDEX ${INDEX} ON ${row!.schema}.wake_ceiling_episodes USING btree (worker_id, ended_at)`);
  });

  it("holdOne's closed-episode lookup is planned on that index", async () => {
    const plan = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': unknown }[]>(
        `EXPLAIN (FORMAT JSON) SELECT max(ended_at) AS last FROM wake_ceiling_episodes WHERE worker_id = '${workerId}' AND ended_at IS NOT NULL`,
      );
      return JSON.stringify(rows[0]!['QUERY PLAN']);
    });
    expect(plan).toContain(`"Index Name":"${INDEX}"`);
    expect(plan).not.toContain('"Node Type":"Seq Scan"');
  });
});
