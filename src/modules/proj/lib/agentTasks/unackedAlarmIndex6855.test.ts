/**
 * #6855 — the partial index that serves `pendingTaskWakes`' reads of unacknowledged alarms by event type: the wake-budget
 * alarm and the task-less alarms. Without it each read goes through every unacknowledged alarm of every App. Prisma can't
 * model a partial index, so it lives in post-push.sql and migration 20261216190000. The timings are measured on a
 * production-sized seed, not here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WAKE_BUDGET_EVENT_TYPE } from './events.js';
import { pendingTaskWakes } from './taskWakes.js';

const INDEX = 'agent_team_events_unacked_alarm_type_idx';

/** The statements `pendingTaskWakes` sends, in order, without running them. */
async function wakeStatements(): Promise<Prisma.Sql[]> {
  const sent: Prisma.Sql[] = [];
  const recorder = { $queryRaw: async (q: Prisma.Sql) => { sent.push(q); return []; } };
  await pendingTaskWakes(recorder as never, ['a-worker'], new Date());
  return sent;
}

beforeEach(() => cleanDb(db));

describe('#6855 the index on unacknowledged alarms by type', () => {
  it('exists and is valid, with this exact shape', async () => {
    const rows = await db.$queryRaw<{ def: string; valid: boolean }[]>(Prisma.sql`
      SELECT pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass(${INDEX})`);
    expect(rows).toEqual([{
      def: `CREATE INDEX ${INDEX} ON public.agent_team_events USING btree (type) WHERE ((severity = 'alarm'::text) AND (acknowledged_at IS NULL))`,
      valid: true,
    }]);
  });

  it('serves the wake-budget read and the task-less read among many unacknowledged alarms of other types', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'Alarms', urn: 'alarms-6855.test' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'alarms-6855.test:app' } });
    await db.$executeRaw(Prisma.sql`
      INSERT INTO agent_team_events (id, app_id, type, severity, chain, payload, created_at)
      SELECT 'alarm-' || g, ${app.id}, 'stall.no-progress', 'alarm', '[]'::jsonb, '{}'::jsonb, timestamp '2026-12-01' + g * interval '1 second'
      FROM generate_series(1, 5000) g`);
    await db.$executeRawUnsafe('ANALYZE agent_team_events');
    // #7056: what an earlier file of the same worker database can leave behind. `cleanDb` empties `workers` with a DELETE,
    // which keeps the table's statistics, so the planner may expect one worker and start the task-less read from it.
    await db.$executeRawUnsafe('ANALYZE workers');
    const statements = await wakeStatements();
    const budget = statements.filter((s) => s.values.includes(WAKE_BUDGET_EVENT_TYPE));
    const taskless = statements.filter((s) => s.sql.includes('dark_worker_episodes'));
    expect([budget.length, taskless.length]).toEqual([1, 1]);
    for (const s of [...budget, ...taskless]) {
      const plan = (await db.$queryRaw<{ 'QUERY PLAN': string }[]>(Prisma.sql`EXPLAIN ${s}`)).map((r) => r['QUERY PLAN']).join('\n');
      expect(plan).toContain(INDEX);
    }
  });
});
