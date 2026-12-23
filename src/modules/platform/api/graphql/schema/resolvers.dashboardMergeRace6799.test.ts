/**
 * #6799 item 2 (follow-up of #809 / #6754): a dashboard save (`setDashboardWidgets`) on the target that runs while a
 * merge moves the source's tiles must not leave two tiles at one position.
 *
 * The save serializes on a per-user advisory lock; the merge must take the same lock, and because its SERIALIZABLE
 * snapshot is older than any wait (findings:serializable-advisory-wait-keeps-old-snapshot), it must also notice a save
 * that committed while it waited and re-run. Both orders are pinned, each with the real save resolver.
 *
 * #8111 adds two more: the merge takes the layout locks before the user rows (the other order deadlocks with a save),
 * and a save from the merged-away user that was queued behind the merge is refused.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { mergeUsers } from '../../../../auth/test/mergeConsent.js';
import { dashboardMutations } from './resolvers.dashboard.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

/** A place to pause: the first `<model>.<method>` call whose arguments `matches`. */
interface HookPoint {
  call: `${string}.${string}`;
  matches?: (args: unknown) => boolean;
}

/** The merge judging the target's tiles: by then it holds every lock it takes. */
const MERGE_HOLDS_ALL_LOCKS: HookPoint = { call: 'dashboardWidget.count' };
/** The save's first write: it holds its layout lock and has inserted nothing. */
const SAVE_BEFORE_WRITES: HookPoint = { call: 'dashboardWidget.deleteMany' };
/** The save's closing read, the one that orders the layout: every tile is written and nothing is committed. */
const SAVE_BEFORE_COMMIT: HookPoint = {
  call: 'dashboardWidget.findMany',
  matches: (args) => (args as { orderBy?: unknown }).orderBy !== undefined,
};

/** The pauses armed for the running test. Each fires once. */
const hooks = new Map<HookPoint, () => Promise<void>>();
/** Releases every pause and waits out every transaction, so a failed assertion strands none. */
const cleanups: Array<() => Promise<unknown>> = [];

beforeEach(async () => { await cleanDb(db); });
afterEach(async () => {
  hooks.clear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** Arm `point`: `reached` resolves when a transaction gets there, and it stays there until `release()`. */
function pauseAt(point: HookPoint) {
  const reached = deferred();
  const go = deferred();
  hooks.set(point, async () => { reached.resolve(); await go.promise; });
  cleanups.push(async () => go.resolve());
  return { reached: reached.promise, release: go.resolve };
}

/** Keep `work` from outliving its test (and from being an unhandled rejection before it is awaited). */
function tracked<T>(work: Promise<T>): Promise<T> {
  cleanups.push(() => work.catch(() => undefined));
  work.catch(() => undefined);
  return work;
}

/**
 * The shared client, except that an interactive transaction stops at any armed {@link HookPoint}, `pid()` names the
 * backend of the latest transaction it opened, and `failures` keeps every error a transaction ended with.
 */
function hookedDb(): { client: PrismaClient; pid: () => number; failures: Error[] } {
  let pid = 0;
  const failures: Error[] = [];
  const armed = (model: string, method?: string) => [...hooks.keys()]
    .filter((point) => (method ? point.call === `${model}.${method}` : point.call.startsWith(`${model}.`)));
  const wrapTx = (tx: object) => new Proxy(tx, {
    get(t, model) {
      const delegate = Reflect.get(t, model) as Record<string, unknown>;
      if (typeof model !== 'string' || armed(model).length === 0) return delegate;
      return new Proxy(delegate, {
        get(d, method) {
          const fn = Reflect.get(d, method);
          if (typeof fn !== 'function') return fn;
          return async (...args: unknown[]) => {
            const point = armed(model, String(method)).find((p) => p.matches?.(args[0]) ?? true);
            const pause = point && hooks.get(point);
            if (point && pause) {
              hooks.delete(point);
              await pause();
            }
            return (fn as (...a: unknown[]) => unknown).apply(d, args);
          };
        },
      });
    },
  });
  const client = new Proxy(db, {
    get(real, prop) {
      if (prop === '$transaction') {
        return async (fn: (tx: object) => Promise<unknown>, opts?: object) => {
          try {
            return await real.$transaction(async (tx) => {
              pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
              return fn(wrapTx(tx));
            }, opts);
          } catch (e) {
            failures.push(e as Error);
            throw e;
          }
        };
      }
      const v = Reflect.get(real, prop);
      // Bind the client's own `$` methods; any other property passes through as it is (a Proxy must return a
      // non-configurable property's own value).
      return typeof v === 'function' && typeof prop === 'string' && prop.startsWith('$') ? v.bind(real) : v;
    },
  });
  return { client, pid: () => pid, failures };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Resolve once some backend of this database waits on a lock `holderPid` holds. */
async function blockedBy(holderPid: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
    if (n > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no backend blocked by pid ${holderPid}`);
}

const save = (client: PrismaClient, userId: string, n: number) =>
  dashboardMutations.setDashboardWidgets(undefined, {
    widgets: Array.from({ length: n }, () => ({ type: 'MEMORY_STATS', span: 4, rowSpan: 1, config: { saved: true } })),
  }, { userId, db: client } as unknown as Context);

const tile = (userId: string, position: number) =>
  db.dashboardWidget.create({ data: { userId, type: 'MEMORY_STATS', position, config: { moved: true } } });

async function setup() {
  const source = await db.user.create({ data: { handle: 'race-source' } });
  const target = await db.user.create({ data: { handle: 'race-target' } });
  await tile(source.id, 0);
  await tile(source.id, 1);
  return { source, target };
}

async function targetLayout(targetId: string) {
  const rows = await db.dashboardWidget.findMany({ where: { userId: targetId }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  return rows.map((w) => [w.position, w.config]);
}

describe('#6799 a dashboard save racing a merge into the same target', () => {
  it('a save that starts while the merge holds the target waits, then replaces the merged layout', async () => {
    const { source, target } = await setup();
    const paused = pauseAt(MERGE_HOLDS_ALL_LOCKS);
    const merge = hookedDb();
    const merging = tracked(mergeUsers(merge.client, { sourceUserId: source.id, targetUserId: target.id }));
    await paused.reached;
    const saving = tracked(save(db, target.id, 1));
    await blockedBy(merge.pid());
    paused.release();
    await merging;
    await saving;
    // Last writer wins: the save's one tile is the layout, not a union with the moved tiles.
    expect(await targetLayout(target.id)).toEqual([[0, { saved: true }]]);
  }, 30_000);

  it('a save that commits while the merge waits for it makes the merge re-run and keep the saved layout', async () => {
    const { source, target } = await setup();
    const paused = pauseAt(SAVE_BEFORE_COMMIT);
    const saver = hookedDb();
    const saving = tracked(save(saver.client, target.id, 1));
    await paused.reached;
    const merge = hookedDb();
    const merging = tracked(mergeUsers(merge.client, { sourceUserId: source.id, targetUserId: target.id }));
    await blockedBy(saver.pid());
    paused.release();
    await saving;
    await merging;
    // The freshness check, not the lock, is what this exercises: the merge waited, saw its snapshot lacked the
    // saved tile, and re-ran once.
    expect(merge.failures.map((e) => e.name)).toEqual(['AuthoritySnapshotStale']);
    // So it judged the target after the save and deleted the source's tiles.
    expect(await targetLayout(target.id)).toEqual([[0, { saved: true }]]);
    expect(await db.dashboardWidget.count({ where: { userId: source.id } })).toBe(0);
  }, 30_000);
});

describe('#8111 a dashboard save and a merge take their locks in one order', () => {
  it('a merge that starts while a save holds the layout waits for it, with no deadlock', async () => {
    const { source, target } = await setup();
    const paused = pauseAt(SAVE_BEFORE_WRITES);
    const saver = hookedDb();
    const saving = tracked(save(saver.client, target.id, 1));
    await paused.reached;
    const merge = hookedDb();
    const merging = tracked(mergeUsers(merge.client, { sourceUserId: source.id, targetUserId: target.id }));
    await blockedBy(saver.pid());
    // The save now inserts a tile, which takes the target's user row FOR KEY SHARE. A merge that held that row
    // FOR UPDATE while it waited for the layout lock would deadlock with it (40P01 on one side).
    paused.release();
    await saving;
    await merging;
    expect(saver.failures).toEqual([]);
    expect(merge.failures.map((e) => e.name)).toEqual(['AuthoritySnapshotStale']);
  }, 30_000);
});

describe('#8111 a save from the merged-away user, queued behind the merge', () => {
  it('is refused and leaves no tile on the tombstone', async () => {
    const { source, target } = await setup();
    const paused = pauseAt(MERGE_HOLDS_ALL_LOCKS);
    const merge = hookedDb();
    const merging = tracked(mergeUsers(merge.client, { sourceUserId: source.id, targetUserId: target.id }));
    await paused.reached;
    const saving = tracked(save(db, source.id, 1));
    await blockedBy(merge.pid());
    paused.release();
    await merging;
    await expect(saving).rejects.toMatchObject({ extensions: { code: 'UNAUTHENTICATED' } });
    expect(await db.dashboardWidget.count({ where: { userId: source.id } })).toBe(0);
    // The merge's own result stands: the target had no tiles, so it has the source's two.
    expect(await targetLayout(target.id)).toEqual([[0, { moved: true }], [1, { moved: true }]]);
  }, 30_000);
});
