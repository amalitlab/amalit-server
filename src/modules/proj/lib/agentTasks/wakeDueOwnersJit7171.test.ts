/**
 * #7171 — the escalation step's due-wake read (`wakeDueOwners`, `/* wake-due-owners *\/`) runs with JIT off, locally to
 * its own transaction.
 *
 * On the production-shaped copy the read returned 0 rows in 0.26 ms of execution, yet took ~460 ms a pass: the planner
 * multiplies the selectivities of `woken_at IS NULL` and `ended_at IS NULL` as if independent (a row is woken or ended,
 * never both), estimates 66,127 rows from `agent_team_alarm_schedule_open_due_idx`, prices the plan above
 * `jit_above_cost`, and JIT-compiles 127 functions for it. The fix is the #4273 precedent (`setWorkerActivityPlanSettings`):
 * `set_config('jit', 'off', true)`, local to the transaction, so it never reaches the next user of the pooled connection.
 * The answer is unchanged: which rows are woken or closed (cor:agt:050:19, :20) is pinned by stall.test.ts and
 * endedAlarmEpisodes2200.test.ts; here only that a due wake is still woken under the setting.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { umbrellaProjectOf } from '../../../../shared/test/umbrellaProject.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { evaluateStalls, wakeDueOwners } from './stall.js';

const at = (hhmm: string): Date => new Date(`2026-10-09T${hhmm}:00Z`);

let appId: string;
let ada: string;
let anne: string;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Jit', urn: `jit-${n}.example` } });
  const agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team Agent', urn: `jit-${n}.example:team-agent` }, select: { id: true } })).id;
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `jit-${n}.example:team` }, select: { id: true } })).id;
  const worker = async (name: string) => (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase() }, select: { id: true } })).id;
  ada = await worker('Ada');
  anne = await worker('Anne');
});

/**
 * `db` with every transaction's `$queryRaw` watched: just before the wake-due-owners statement runs, read `jit` on the
 * SAME transaction. Returns the client to pass in and the settings seen.
 */
/** A property of the real client, its methods bound to it (Prisma's client does not run with a Proxy as `this`). */
const bound = (target: object, prop: string | symbol): unknown => {
  const v = Reflect.get(target, prop);
  return typeof v === 'function' ? v.bind(target) : v;
};

function watched(): { client: PrismaClient; seen: string[] } {
  const seen: string[] = [];
  const client = new Proxy(db, {
    get(target, prop) {
      if (prop !== '$transaction') return bound(target, prop);
      return (fn: (tx: any) => Promise<unknown>, opts?: unknown) =>
        target.$transaction(async (tx) => {
          const txWatched = new Proxy(tx, {
            get(t, p) {
              if (p !== '$queryRaw') return bound(t, p);
              return async (strings: TemplateStringsArray, ...values: unknown[]) => {
                if (Array.isArray(strings) && strings.join('').includes('/* wake-due-owners */')) {
                  const [{ jit }] = await t.$queryRaw<{ jit: string }[]>`SELECT current_setting('jit') AS jit`;
                  seen.push(jit);
                }
                return t.$queryRaw(strings, ...values);
              };
            },
          });
          return fn(txWatched);
        }, opts as any);
    },
  }) as unknown as PrismaClient;
  return { client, seen };
}

const jitNow = async (): Promise<string> => (await db.$queryRaw<{ jit: string }[]>`SELECT current_setting('jit') AS jit`)[0].jit;

describe('#7171 — wakeDueOwners reads its due wakes with JIT off, locally to its transaction', () => {
  it('a pass with nothing due (the measured case) reads with JIT off, and the setting does not outlive the pass', async () => {
    const before = await jitNow();
    const { client, seen } = watched();
    expect(await wakeDueOwners(client, at('10:00'))).toBe(0);
    expect(seen).toEqual(['off']);
    expect(await jitNow()).toBe(before);
  });

  it('a due wake is still woken under the setting (same answer)', async () => {
    await db.agentTask.create({ data: { appId, title: 'T', createdAt: at('09:00'), ownerWorkerId: ada, assigneeWorkerId: anne, assignedAt: at('10:00'), parentTaskId: await umbrellaProjectOf(db, appId, ada, at('08:00')) } });
    expect((await evaluateStalls(db, at('10:15'))).length).toBe(1);
    // The raise wakes the nearest owner at once; a next owner falls due a window later. Stated directly: one more owner
    // row on the raised alarm, due now, its episode still running (the task is still not started).
    const [alarm] = await db.agentTeamEvent.findMany({ where: { appId, severity: 'alarm' }, select: { id: true } });
    const last = await db.agentTeamAlarmSchedule.count({ where: { eventId: alarm.id } });
    await db.agentTeamAlarmSchedule.create({ data: { eventId: alarm.id, chainIndex: last, dueAt: at('10:16') } });
    const { client, seen } = watched();
    expect(await wakeDueOwners(client, at('10:16'))).toBe(1);
    expect(seen).toEqual(['off']);
    expect((await db.agentTeamAlarmSchedule.findUniqueOrThrow({ where: { eventId_chainIndex: { eventId: alarm.id, chainIndex: last } } })).wokenAt).toEqual(at('10:16'));
  });
});
