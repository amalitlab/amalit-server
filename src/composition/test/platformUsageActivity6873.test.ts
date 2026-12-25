/**
 * hadron-server#6873, part B (#6153, slice 09): the dashboard's usage widget reaches `analytics`' query through
 * `platform`'s slot `usageActivity` (`platform/needs.ts`), and `platform` no longer imports `analytics`.
 *
 * The access side (cor:acl:090:01) is what these tests hold. The query's memory read gate judges whoever's context
 * it is given, so the slot must hand on the CALLER's context, the same object, and the filler must add nothing and
 * drop nothing. The end-to-end proof that the gate still applies to a widget is `platform`'s own
 * `resolvers.dashboard.test.ts` ("a memory the caller can't read yields empty buckets"), which passes unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { providePlatformNeeds } from '../hooks.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { platformNeeds, type UsageActivityBucketSize, type UsageActivityRead } from '../../modules/platform/needs.js';
import { usageQueries } from '../../modules/analytics/api/graphql/schema/resolvers.query.usage.js';
import { isUsageActivityBucketSize } from '../../modules/analytics/lib/usageActivity.js';
import { assertRequiredNeedsFilled, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

describe("platform's slot usageActivity (hadron-server#6873)", () => {
  it("the composition fills it under analytics' name, with analytics' own guard", () => {
    const restore = platformNeeds.clearForTests();
    try {
      expect(platformNeeds.unfilled()).toContain('platform.usageActivity');
      providePlatformNeeds();
      expect(platformNeeds.providers().usageActivity).toEqual(['analytics']);
      expect(platformNeeds.use('usageActivity')().isBucketSize).toBe(isUsageActivityBucketSize);
      expect(platformNeeds.unfilled()).toEqual([]);
    } finally {
      restore();
    }
  });

  it("the composition's filler runs analytics' query with the caller's own context and arguments, the same objects, and returns its answer", async () => {
    const restore = platformNeeds.clearForTests();
    const answer = [{ date: '2026-12-17', reads: 3, writes: 1 }];
    const query = vi.spyOn(usageQueries, 'usageActivity').mockResolvedValue(answer);
    try {
      providePlatformNeeds();
      const caller: Context = { workerCredential: null, db, userId: 'the-caller', roles: ['READER'] };
      const args = { from: '2026-12-10T00:00:00.000Z', to: '2026-12-17T00:00:00.000Z', bucket: 'DAY' as const, memoryRefs: ['m1'], timeZone: 'UTC' };

      const out = await platformNeeds.use('usageActivity')().query(args, caller);

      expect(query).toHaveBeenCalledTimes(1);
      const [root, passedArgs, passedCtx] = query.mock.calls[0]!;
      expect(root).toBeNull();
      expect(passedArgs).toBe(args);
      // A plain boolean: on a mismatch vitest would try to print the database client inside the context.
      expect(passedCtx === caller, "the context handed on is the caller's own object").toBe(true);
      expect(out).toBe(answer);
    } finally {
      query.mockRestore();
      restore();
    }
  });

  it('an empty slot refuses and stops the server from starting', () => {
    const restore = platformNeeds.clearForTests();
    try {
      expect(() => platformNeeds.use('usageActivity')).toThrow(NeedsUnfilledError);
      expect(unfilledRequiredNeeds()).toContain('platform.usageActivity');
      expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
    } finally {
      restore();
    }
  });
});

describe('the dashboard widget USAGE_ACTIVITY asks through the slot (hadron-server#6873)', () => {
  let user: { id: string };
  const ctxOf = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
  const widget = (config: unknown) => ({ type: 'USAGE_ACTIVITY', span: 4, rowSpan: 1, config });

  beforeEach(async () => {
    await cleanDb(db);
    user = await db.user.create({ data: { id: generateId(), handle: `ua-${generateId().slice(-8)}` } });
  });

  /** Fill the slot with a stand-in, keeping the register's other slot as the composition fills it. */
  function withStandIn(read: UsageActivityRead): () => void {
    const restore = platformNeeds.clearForTests();
    providePlatformNeeds();
    platformNeeds.provide('usageActivity', 'analytics', () => read);
    return restore;
  }

  it("with the caller's own context (the same object), the guarded bucket and the configured memories", async () => {
    const query = vi.fn(async () => [{ date: '2026-12-17', reads: 2, writes: 0 }]);
    const guarded: unknown[] = [];
    const isBucketSize = (v: unknown): v is UsageActivityBucketSize => { guarded.push(v); return v === 'MONTH'; };
    const restore = withStandIn({ query, isBucketSize });
    try {
      const caller = ctxOf(user.id);
      await M.setDashboardWidgets(null, { widgets: [widget({ bucket: 'MONTH', memoryRefs: ['m1', 'm2'], timeZone: 'Europe/Berlin', windowDays: 30 })] }, caller);

      const data = await Q.dashboardWidgetData(null, {}, caller);

      expect(guarded).toEqual(['MONTH']);
      expect(query).toHaveBeenCalledTimes(1);
      const [args, passedCtx] = query.mock.calls[0] as unknown as [Record<string, unknown>, Context];
      // A plain boolean: on a mismatch vitest would try to print the database client inside the context.
      expect(passedCtx === caller, "the context handed on is the caller's own object").toBe(true);
      expect(args).toMatchObject({ bucket: 'MONTH', memoryRefs: ['m1', 'm2'], timeZone: 'Europe/Berlin' });
      expect(new Date(args.to as string).getTime() - new Date(args.from as string).getTime()).toBe(30 * 86_400_000);
      expect(data[0].data).toEqual({ windowDays: 30, buckets: [{ date: '2026-12-17', reads: 2, writes: 0 }] });
    } finally {
      restore();
    }
  });

  it('a bucket the guard does not know never reaches the query', async () => {
    const query = vi.fn(async () => []);
    const restore = withStandIn({ query, isBucketSize: (v: unknown): v is UsageActivityBucketSize => false });
    try {
      const caller = ctxOf(user.id);
      await M.setDashboardWidgets(null, { widgets: [widget({ bucket: 'DROP TABLE nodes' })] }, caller);
      await Q.dashboardWidgetData(null, {}, caller);
      expect((query.mock.calls[0] as unknown as [Record<string, unknown>])[0].bucket).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("a query that throws is this widget's bad config, as before; an unfilled slot is not, and fails the read loudly", async () => {
    const caller = ctxOf(user.id);
    await M.setDashboardWidgets(null, { widgets: [widget({ timeZone: 'Mars/Olympus_Mons' })] }, caller);

    const restoreThrowing = withStandIn({
      query: async () => { throw new Error('Unknown IANA time zone'); },
      isBucketSize: (v: unknown): v is UsageActivityBucketSize => false,
    });
    try {
      const data = await Q.dashboardWidgetData(null, {}, caller);
      expect(data[0].data).toEqual({ windowDays: 7, buckets: [], invalidConfig: true });
    } finally {
      restoreThrowing();
    }

    const restoreEmpty = platformNeeds.clearForTests();
    try {
      await expect(Q.dashboardWidgetData(null, {}, caller)).rejects.toThrow(NeedsUnfilledError);
    } finally {
      restoreEmpty();
    }
  });
});
