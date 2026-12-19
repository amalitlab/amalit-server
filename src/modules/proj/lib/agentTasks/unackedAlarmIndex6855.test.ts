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
import { WAKE_BUDGET_EVENT_TYPE } from '../../../platform/lib/agentTasks/events.js';
import { pendingTaskWakes } from './taskWakes.js';

const INDEX = 'agent_team_events_unacked_alarm_type_idx';

type PlanNode = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; Plans?: PlanNode[] };
const flatten = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(flatten)];

/** The statements `pendingTaskWakes` sends, in order, without running them. */
async function wakeStatements(): Promise<Prisma.Sql[]> {
  const sent: Prisma.Sql[] = [];
  const recorder = { worker: { findMany: async () => [{ appId: 'an-app' }] }, $queryRaw: async (q: Prisma.Sql) => { sent.push(q); return []; } };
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

  /**
   * #7056: whether the index CAN serve the reads, not whether the planner prefers it. The preference depends on the
   * statistics earlier files leave in the worker database: `cleanDb` empties `workers` with a DELETE, which keeps them,
   * and with one worker expected the task-less read starts from `workers` and finds the alarms by subject. So the plan is
   * made with every other index of the table gone and sequential scans off, in a transaction that is rolled back.
   * #7092: the task-less read finds the alarms that stop with their episode from the open episodes, by primary key, and
   * only the others by type. So the primary key stays for that read, and goes before the wake-budget read is planned.
   * No ANALYZE here: its row counts survive a rollback and would reach the later files of this worker database.
   */
  it('can serve the wake-budget read and the task-less read, by type, whatever the planner would prefer', async () => {
    const statements = await wakeStatements();
    const budget = statements.filter((s) => s.values.includes(WAKE_BUDGET_EVENT_TYPE));
    const taskless = statements.filter((s) => s.sql.includes('dark_worker_episodes'));
    expect([budget.length, taskless.length]).toEqual([1, 1]);
    class Rollback extends Error {}
    await db.$transaction(async (tx) => {
      const dropOthers = (keepPrimaryKey: boolean) => tx.$executeRawUnsafe(`DO $$
        DECLARE r record;
        BEGIN
          FOR r IN SELECT i.indexrelid::regclass AS idx, c.conname FROM pg_index i
                   LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.conrelid = i.indrelid AND c.contype IN ('p', 'u', 'x')
                   WHERE i.indrelid = 'agent_team_events'::regclass AND i.indexrelid IS DISTINCT FROM to_regclass('${INDEX}')
                     ${keepPrimaryKey ? 'AND NOT i.indisprimary' : ''}
          LOOP
            IF r.conname IS NULL THEN EXECUTE format('DROP INDEX %s', r.idx);
            ELSE EXECUTE format('ALTER TABLE agent_team_events DROP CONSTRAINT %I CASCADE', r.conname);
            END IF;
          END LOOP;
        END $$`);
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      await tx.$executeRawUnsafe('SET LOCAL max_parallel_workers_per_gather = 0');
      for (const [read, s] of [['task-less', taskless[0]], ['wake budget', budget[0]]] as const) {
        await dropOthers(read === 'task-less');
        const rows = await tx.$queryRaw<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>(Prisma.sql`EXPLAIN (FORMAT JSON) ${s}`);
        const nodes = flatten(rows[0]['QUERY PLAN'][0].Plan);
        const scans = nodes.filter((n) => n['Index Name'] === INDEX);
        // One scan, or several under a BitmapOr. Without a condition on `type` a scan goes through every unacknowledged
        // alarm. That `type` is the leading column is the shape test's to check.
        expect(scans.length, `${read}: the index is not in the plan`).toBeGreaterThan(0);
        for (const n of scans) expect(n['Index Cond'] ?? 'no index condition', read).toContain('(type = ');
        expect(nodes.filter((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'agent_team_events'), read).toEqual([]);
      }
      throw new Rollback();
    }, { timeout: 30_000 }).catch((err) => { if (!(err instanceof Rollback)) throw err; });
  }, 40_000);
});
