/**
 * hadron-server#7497, tie A: `inTaskWriteTx` and the two App locks it takes (`lockTaskGraph`, `lockWakeBudget`) live
 * in `platform`, and `platform`'s doors import them from there, not from `proj`.
 *
 * Red on `main`: the files below do not exist there. They pin the move's three promises: the locks keep their names
 * and their modes, the write transaction takes them in the order it always has (stop fence, task graph, reportsTo
 * graph, worker locks, member row, wake budget, worker row), and the old paths still re-export the same functions.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { lockTaskGraph, lockWakeBudget } from '../lib/agentTasks/appLocks.js';
import { inTaskWriteTx } from '../api/graphql/schema/taskWriteTx.js';
import { loadApp, resolveTaskActor } from '../api/graphql/schema/appAccessGate.js';
import * as projBlockers from '../../proj/lib/agentTasks/blockers.js';
import * as teamWakes from '../../team/lib/tickers/dueWakes.js';
import * as projTask from '../../proj/api/graphql/schema/resolvers.agentTask.js';

let appId: string, ownerId: string;
const ctx = (): Context => ({ db, userId: ownerId, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  ownerId = (await db.user.create({ data: { id: generateId(), name: 'Owner', handle: 'syntheticowner' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), ownerUserId: ownerId, name: 'Synthetic', urn: 'syntheticowner:app' } })).id;
});

/** The advisory locks this backend holds on `key`, as lock modes (the key is hashed as the App locks are). */
async function held(tx: { $queryRaw: typeof db.$queryRaw }, key: string): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ mode: string }>>`
    SELECT mode FROM pg_locks
    WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
      AND classid::text::bigint = ((hashtextextended(${key}, 0) >> 32) & 4294967295)
      AND objid::text::bigint = (hashtextextended(${key}, 0) & 4294967295)`;
  return rows.map((r) => r.mode);
}

describe('the two App locks, now in platform', () => {
  it('lockTaskGraph keeps its key and its two modes', async () => {
    await db.$transaction(async (tx) => {
      await lockTaskGraph(tx, appId, 'shared');
      expect(await held(tx, 'task-blockers:' + appId)).toEqual(['ShareLock']);
    });
    await db.$transaction(async (tx) => {
      await lockTaskGraph(tx, appId);
      expect(await held(tx, 'task-blockers:' + appId)).toEqual(['ExclusiveLock']);
    });
  });

  it('lockWakeBudget keeps its key, exclusive', async () => {
    await db.$transaction(async (tx) => {
      await lockWakeBudget(tx, appId);
      expect(await held(tx, 'wakebudget:' + appId)).toEqual(['ExclusiveLock']);
    });
  });

  it('the old paths re-export the same functions', () => {
    expect(projBlockers.lockTaskGraph).toBe(lockTaskGraph);
    expect(teamWakes.lockWakeBudget).toBe(lockWakeBudget);
    expect(projTask.inTaskWriteTx).toBe(inTaskWriteTx);
  });
});

describe('inTaskWriteTx in platform', () => {
  it('holds the stop fence, the task graph and (when asked) the wake budget while the write runs', async () => {
    const c = ctx();
    const app = (await loadApp(c, appId))!;
    const actor = (await resolveTaskActor(c, app))!;
    const seen = await inTaskWriteTx(c, app, actor, () => new Error('refused') as never, async (tx) => ({
      graph: await held(tx, 'task-blockers:' + appId),
      budget: await held(tx, 'wakebudget:' + appId),
    }), { wakeBudgetLock: true });
    expect(seen).toEqual({ graph: ['ShareLock'], budget: ['ExclusiveLock'] });
    const without = await inTaskWriteTx(c, app, actor, () => new Error('refused') as never, async (tx) => held(tx, 'wakebudget:' + appId));
    expect(without).toEqual([]);
  });

  it('takes the locks in the order the write always took them', () => {
    const body = readFileSync(join(import.meta.dirname, '../api/graphql/schema/taskWriteTx.ts'), 'utf8');
    const at = (s: string) => {
      const i = body.indexOf(s);
      expect(i, s).toBeGreaterThan(-1);
      return i;
    };
    const order = [
      'await lockStopFence(tx, app.id',
      'await lockTaskGraph(tx, app.id',
      'await lockAppReportsTo(tx, app.id',
      'await lockWorkersForAssignment(tx, workers)',
      'FROM app_members WHERE app_id',
      'await lockWakeBudget(tx, app.id)',
      'FROM workers WHERE id = ${workerId}',
    ].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('reaches the stop fence through platform\'s own slot, never through proj', () => {
    const body = readFileSync(join(import.meta.dirname, '../api/graphql/schema/taskWriteTx.ts'), 'utf8');
    expect(body).toMatch(/lockStopFence[^;]*workerWriteNeeds\.js/s);
    expect(body).not.toMatch(/from '[^']*\/proj\//);
    expect(body).not.toMatch(/from '[^']*\/team\//);
  });
});
