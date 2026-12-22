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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { lockTaskGraph, lockWakeBudget } from '../lib/agentTasks/appLocks.js';
import { inTaskWriteTx } from '../api/graphql/schema/taskWriteTx.js';
import { loadApp, resolveTaskActor } from '../api/graphql/schema/appAccessGate.js';

let appId: string, ownerId: string;
const ctx = (): Context => ({ db, userId: ownerId, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  ownerId = (await db.user.create({ data: { id: generateId(), name: 'Owner', handle: 'syntheticowner' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), ownerUserId: ownerId, name: 'Synthetic', urn: 'syntheticowner:app' } })).id;
});

/** The stop fence's modes on this backend: its key is `hashtext('stop-signals:'+appId)`, one 32-bit hash widened to the lock's bigint. */
async function heldStopFence(tx: { $queryRaw: typeof db.$queryRaw }, appId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ mode: string }>>`
    SELECT mode FROM pg_locks
    WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
      AND classid::text::bigint = ((hashtext(${'stop-signals:' + appId})::bigint >> 32) & 4294967295)
      AND objid::text::bigint = (hashtext(${'stop-signals:' + appId})::bigint & 4294967295)`;
  return rows.map((r) => r.mode);
}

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
});

describe('inTaskWriteTx in platform', () => {
  it('holds the stop fence, the task graph and (when asked) the wake budget while the write runs', async () => {
    const c = ctx();
    const app = (await loadApp(c, appId))!;
    const actor = (await resolveTaskActor(c, app))!;
    const seen = await inTaskWriteTx(c, app, actor, () => new Error('refused') as never, async (tx) => ({
      fence: await heldStopFence(tx, appId),
      graph: await held(tx, 'task-blockers:' + appId),
      budget: await held(tx, 'wakebudget:' + appId),
    }), { wakeBudgetLock: true });
    expect(seen).toEqual({ fence: ['ShareLock'], graph: ['ShareLock'], budget: ['ExclusiveLock'] });
    const without = await inTaskWriteTx(c, app, actor, () => new Error('refused') as never, async (tx) => held(tx, 'wakebudget:' + appId));
    expect(without).toEqual([]);
  });

  it('takes the locks in the order the write always took them, observed as the calls happen', async () => {
    const calls: string[] = [];
    const appLocks = await import('../lib/agentTasks/appLocks.js');
    const reportsTo = await import('../lib/workerReportsTo.js');
    const writeNeeds = await import('../lib/workerWriteNeeds.js');
    const workerLock = await import('../lib/agentTasks/workerLock.js');
    /** Each lock still runs as it did; the spy only writes down that it was called. */
    const record = <M extends object>(mod: M, name: keyof M & string, label: string) => {
      const original = mod[name] as unknown as (...a: unknown[]) => unknown;
      (vi.spyOn(mod as Record<string, never>, name as never) as unknown as { mockImplementation(f: (...a: unknown[]) => unknown): void })
        .mockImplementation((...args: unknown[]) => { calls.push(label); return original(...args); });
    };
    try {
      record(writeNeeds, 'lockStopFence', 'stop fence');
      record(appLocks, 'lockTaskGraph', 'task graph');
      record(reportsTo, 'lockAppReportsTo', 'reportsTo');
      record(workerLock, 'lockWorkersForAssignment', 'worker locks');
      record(appLocks, 'lockWakeBudget', 'wake budget');
      const c = ctx();
      const app = (await loadApp(c, appId))!;
      const actor = (await resolveTaskActor(c, app))!;
      await inTaskWriteTx(c, app, actor, () => new Error('refused') as never, async () => {
        calls.push('write');
      }, { wakeBudgetLock: true, lockWorkerIds: [generateId()] });
      expect(calls).toEqual(['stop fence', 'task graph', 'reportsTo', 'worker locks', 'wake budget', 'write']);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('reaches the stop fence through platform\'s own slot, never through proj', () => {
    const body = readFileSync(join(import.meta.dirname, '../api/graphql/schema/taskWriteTx.ts'), 'utf8');
    expect(body).toMatch(/lockStopFence[^;]*workerWriteNeeds\.js/s);
    expect(body).not.toMatch(/from '[^']*\/proj\//);
    expect(body).not.toMatch(/from '[^']*\/team\//);
  });
});
