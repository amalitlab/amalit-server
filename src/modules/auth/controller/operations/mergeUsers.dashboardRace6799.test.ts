/**
 * #6799 item 1 (follow-up of #809 / #6754): a preset name the merge planned that a concurrent rename takes before the
 * merge's UPDATE is a unique hit; the merge turns it into MergeRaceError and re-plans from a fresh snapshot, so the
 * moved preset takes the next free name instead of the merge failing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { mergeUsers } from '../../test/mergeConsent.js';

beforeEach(async () => { await cleanDb(db); });

/**
 * The shared client, except that inside each interactive transaction `afterPlan` runs once, right after the merge has
 * read the target's presets (its plan), and every error a transaction ends with is kept in `failures`.
 */
function racingDb(targetUserId: string, afterPlan: () => Promise<void>) {
  const failures: unknown[] = [];
  let fired = false;
  const wrapTx = (tx: Record<string, unknown>) => new Proxy(tx, {
    get(t, prop) {
      const v = Reflect.get(t, prop);
      if (prop !== 'dashboardWidgetPreset') return v;
      const delegate = v as { findMany: (args: { where?: { userId?: string } }) => Promise<unknown> };
      return new Proxy(delegate, {
        get(d, method) {
          if (method !== 'findMany') return Reflect.get(d, method);
          return async (args: { where?: { userId?: string } }) => {
            const rows = await d.findMany(args);
            if (!fired && args.where?.userId === targetUserId) { fired = true; await afterPlan(); }
            return rows;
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
            return await real.$transaction((tx) => fn(wrapTx(tx as unknown as Record<string, unknown>)), opts);
          } catch (e) {
            failures.push(e);
            throw e;
          }
        };
      }
      const v = Reflect.get(real, prop);
      // Bind the client's own `$` methods; any other property passes through as it is (a Proxy must return a
      // non-configurable property's own value).
      return typeof v === 'function' && typeof prop === 'string' && prop.startsWith('$') ? v.bind(real) : v;
    },
  }) as PrismaClient;
  return { client, failures };
}

describe('#6799 mergeDashboard MergeRaceError', () => {
  it('re-plans when a concurrent rename takes the planned "(merged)" name', async () => {
    const source = await db.user.create({ data: { handle: 'race-p-source' } });
    const target = await db.user.create({ data: { handle: 'race-p-target' } });
    const preset = (userId: string, name: string) =>
      db.dashboardWidgetPreset.create({ data: { userId, type: 'USAGE_ACTIVITY', name, config: { name } } });
    const tA = await preset(target.id, 'A');
    const tB = await preset(target.id, 'B');
    const sA = await preset(source.id, 'A');
    // The plan renames the source's "A" to "A (merged)"; before the merge writes it, the target's "B" is renamed to
    // exactly that name on another connection and committed.
    const { client, failures } = racingDb(target.id, async () => {
      await db.dashboardWidgetPreset.update({ where: { id: tB.id }, data: { name: 'A (merged)' } });
    });
    await mergeUsers(client, { sourceUserId: source.id, targetUserId: target.id });

    expect(failures).toHaveLength(1);
    expect((failures[0] as Error).name).toBe('MergeRaceError');
    expect((failures[0] as Error).message).toContain("'A (merged)'");
    // Ordered here by [name, id] on code units, so the expected order does not depend on the database's collation.
    const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const after = (await db.dashboardWidgetPreset.findMany({ where: { userId: target.id } }))
      .sort((a, b) => by(a.name, b.name) || by(a.id, b.id));
    // The re-plan saw the rename: the source's preset keeps its id and config under the next free name.
    expect(after.map((p) => [p.id, p.name])).toEqual([[tA.id, 'A'], [sA.id, 'A (merged 2)'], [tB.id, 'A (merged)']]);
    expect(await db.dashboardWidgetPreset.count({ where: { userId: source.id } })).toBe(0);
  });
});
