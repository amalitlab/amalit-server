/**
 * #6799 item 2 (follow-up of #809 / #6754): a dashboard save (`setDashboardWidgets`) on the target that runs while a
 * merge moves the source's tiles must not leave two tiles at one position.
 *
 * The save serializes on a per-user advisory lock; the merge must take the same lock, and because its SERIALIZABLE
 * snapshot is older than any wait (findings:serializable-advisory-wait-keeps-old-snapshot), it must also notice a save
 * that committed while it waited and re-run. Both orders are pinned, each with the real save resolver.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { mergeUsers } from '../../../../auth/test/mergeConsent.js';
import { dashboardMutations } from './resolvers.dashboard.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

beforeEach(async () => { await cleanDb(db); });
afterEach(() => { hooks.clear(); });

/** Calls to pause: `<model>.<method>` inside an interactive transaction run through {@link hookedDb}, after `skip` calls. */
const hooks = new Map<string, { skip: number; run: () => Promise<void> }>();

/**
 * The shared client, except that an interactive transaction's `<model>.<method>` first awaits its hook (once), and
 * `pid()` names the backend of the latest transaction it opened.
 */
function hookedDb(): { client: PrismaClient; pid: () => number } {
  let pid = 0;
  const wrapTx = (tx: object) => new Proxy(tx, {
    get(t, model) {
      const delegate = Reflect.get(t, model) as Record<string, unknown>;
      if (typeof model !== 'string' || ![...hooks.keys()].some((k) => k.startsWith(`${model}.`))) return delegate;
      return new Proxy(delegate, {
        get(d, method) {
          const fn = Reflect.get(d, method);
          const key = `${model}.${String(method)}`;
          if (typeof fn !== 'function' || !hooks.has(key)) return fn;
          return async (...args: unknown[]) => {
            const hook = hooks.get(key);
            if (hook && hook.skip-- === 0) {
              hooks.delete(key);
              await hook.run();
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
        return (fn: (tx: object) => Promise<unknown>, opts?: object) => real.$transaction(async (tx) => {
          pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
          return fn(wrapTx(tx));
        }, opts);
      }
      const v = Reflect.get(real, prop);
      // Bind the client's own `$` methods; any other property passes through as it is (a Proxy must return a
      // non-configurable property's own value).
      return typeof v === 'function' && typeof prop === 'string' && prop.startsWith('$') ? v.bind(real) : v;
    },
  });
  return { client, pid: () => pid };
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
    const mergeIn = deferred();
    const mergeGo = deferred();
    // Pause the merge where it judges the target's tiles: by then it holds every lock it takes.
    hooks.set('dashboardWidget.count', { skip: 0, run: async () => { mergeIn.resolve(); await mergeGo.promise; } });
    const merge = hookedDb();
    const merging = mergeUsers(merge.client, { sourceUserId: source.id, targetUserId: target.id });
    await mergeIn.promise;
    const saving = save(db, target.id, 1);
    await blockedBy(merge.pid());
    mergeGo.resolve();
    await merging;
    await saving;
    // Last writer wins: the save's one tile is the layout, not a union with the moved tiles.
    expect(await targetLayout(target.id)).toEqual([[0, { saved: true }]]);
  }, 30_000);

  it('a save that commits while the merge waits for it makes the merge re-run and keep the saved layout', async () => {
    const { source, target } = await setup();
    const saveIn = deferred();
    const saveGo = deferred();
    // Pause the save at its closing read: it has written its tile and holds its locks, and has not committed.
    hooks.set('dashboardWidget.findMany', { skip: 1, run: async () => { saveIn.resolve(); await saveGo.promise; } });
    const saver = hookedDb();
    const saving = save(saver.client, target.id, 1);
    await saveIn.promise;
    const merging = mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    await blockedBy(saver.pid());
    saveGo.resolve();
    await saving;
    await merging;
    // The merge judged the target after the save (re-running from a fresh snapshot), so the source's tiles are deleted.
    expect(await targetLayout(target.id)).toEqual([[0, { saved: true }]]);
    expect(await db.dashboardWidget.count({ where: { userId: source.id } })).toBe(0);
  }, 30_000);
});
