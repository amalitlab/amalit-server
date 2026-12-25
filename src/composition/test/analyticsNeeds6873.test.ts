/**
 * hadron-server#6873 (#6153, slice 09): `analytics`' register, and who judges a request's activity.
 *
 * Whether a request counts as live activity of its session (cor:agt:020:03) is `platform`'s judgment
 * (`platform/lib/requestActivity.ts`). `analytics`' recorder asks it through the slot `requestCountsAsActivity`
 * (`analytics/needs.ts`) and no longer imports `platform`; the composition fills the slot (`src/composition/hooks.ts`).
 * The filler is read from an emptied register that only the composition then fills, because in a test the live
 * register was filled first by the setup file (finding
 * `hadron-server:findings:test-setup-fixes-the-order-of-several-fillers`).
 *
 * The last test pins the SET of requests that can count: every place that asks the judgment, by file. The move
 * must neither add nor drop one.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { provideAnalyticsNeeds } from '../hooks.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import { recordNodeUsage } from '../../modules/analytics/lib/usageRecorder.js';
import { drainNodeUsage } from '../../shared/lib/pendingUsageWrites.js';
import { attributedRequestActivity } from '../../modules/platform/lib/requestActivity.js';
import {
  assertRequiredNeedsFilled, NeedsNotComposedError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';

describe("analytics' register (hadron-server#6873)", () => {
  it("the composition fills requestCountsAsActivity, the only slot, with platform's judgment", () => {
    const restore = analyticsNeeds.clearForTests();
    try {
      expect(analyticsNeeds.unfilled()).toEqual(['analytics.requestCountsAsActivity']);
      provideAnalyticsNeeds();
      expect(analyticsNeeds.providers()).toEqual({ requestCountsAsActivity: ['platform'] });
      expect(analyticsNeeds.use('requestCountsAsActivity')).toBe(attributedRequestActivity);
      expect(analyticsNeeds.unfilled()).toEqual([]);
    } finally {
      restore();
    }
  });

  it('an empty slot refuses and stops the server from starting, and a process that has not loaded the composition is refused', () => {
    const restore = analyticsNeeds.clearForTests();
    try {
      expect(() => analyticsNeeds.use('requestCountsAsActivity')).toThrow(NeedsUnfilledError);
      // What `createServer` asks before it serves (`src/composition/server.ts`).
      expect(unfilledRequiredNeeds()).toContain('analytics.requestCountsAsActivity');
      expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
      provideAnalyticsNeeds();
      expect(unfilledRequiredNeeds()).not.toContain('analytics.requestCountsAsActivity');
    } finally {
      restore();
    }
    const recompose = uncomposeNeedsForTests();
    try {
      expect(() => analyticsNeeds.use('requestCountsAsActivity')).toThrow(NeedsNotComposedError);
    } finally {
      recompose();
    }
  });

  it.each([true, false])('the recorder stamps what the slot answers (%s), judged once per call at the instant it writes', async (answer) => {
    const restore = analyticsNeeds.clearForTests();
    try {
      const asked = vi.fn(async () => answer);
      analyticsNeeds.provide('requestCountsAsActivity', 'platform', asked);
      const createMany = vi.fn(async (_: { data: Array<{ countsAsActivity: boolean; createdAt: Date; sessionId: string | null }> }) => ({ count: 2 }));
      const db = { usageEvent: { createMany } } as never;
      const principal = { workerCredential: null, userId: 'u1', appId: 'a1', sessionId: 's1' };

      recordNodeUsage(db, 'read', [{ id: 'n1', loc: 'a', memoryId: 'm1' }, { id: 'n2', loc: 'b', memoryId: 'm1' }], principal);
      await drainNodeUsage(db);

      expect(asked).toHaveBeenCalledTimes(1);
      const [askedDb, askedUser, askedSession, opts] = asked.mock.calls[0] as unknown as [unknown, unknown, unknown, { at: Date }];
      expect(askedDb).toBe(db);
      expect(askedUser).toBe(principal);
      expect(askedSession).toBe('s1');
      expect(opts.at).toBeInstanceOf(Date);
      expect(createMany).toHaveBeenCalledTimes(1);
      const rows = createMany.mock.calls[0]![0].data;
      expect(rows.map((r) => r.countsAsActivity)).toEqual([answer, answer]);
      expect(rows.map((r) => r.createdAt)).toEqual([opts.at, opts.at]);
      expect(rows.map((r) => r.sessionId)).toEqual(['s1', 's1']);
    } finally {
      restore();
    }
  });
});

/** Every source file under `src` that is not a test, a test helper or generated. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'generated' || entry.name === 'test' || entry.name === 'node_modules') continue;
      sourceFiles(path, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

describe('the requests that can count as session activity (cor:agt:020:03)', () => {
  it('are asked in exactly these places: a new or a dropped one fails here', () => {
    const src = join(import.meta.dirname, '..', '..');
    const direct: Record<string, number> = {};
    const throughSlot: Record<string, number> = {};
    const importers: string[] = [];
    for (const file of sourceFiles(src)) {
      const text = readFileSync(file, 'utf8');
      const name = relative(src, file).split(sep).join('/');
      // A call of the judgment, not its declaration.
      const calls = (text.match(/(?<!function )\battributedRequestActivity\(/g) ?? []).length;
      if (calls > 0) direct[name] = calls;
      if (/from ['"][^'"]*\/requestActivity\.js['"]|import\(['"][^'"]*\/requestActivity\.js['"]\)/.test(text)) importers.push(name);
      const reads = (text.match(/use\('requestCountsAsActivity'\)/g) ?? []).length;
      if (reads > 0) throughSlot[name] = reads;
    }
    expect(direct).toEqual({
      // An LLM call's usage row.
      'modules/billing/lib/metering/index.ts': 1,
      // The `recordUsage` mutation's row, in its transaction; and a run step's row.
      'modules/platform/api/graphql/schema/resolvers.mutation.session.ts': 2,
      // A team-chat or channel delivery to a session-bound reader (the heartbeat of #5606).
      'modules/platform/api/graphql/schema/resolvers.teamChat.ts': 1,
    });
    // Every node read and write, through the recorder.
    expect(throughSlot).toEqual({ 'modules/analytics/lib/usageRecorder.ts': 1 });
    // A call under another name needs the function imported first, so the importers are fixed too: the three callers
    // above and the composition, which hands the function to the slot.
    expect(
      importers.sort(),
      'A file that imports platform/lib/requestActivity.js can decide what counts as session activity (cor:agt:020:03). '
        + 'A new one is listed here with its reason; a module that may not import platform asks through the slot requestCountsAsActivity.',
    ).toEqual([
      'composition/hooks.ts',
      'modules/billing/lib/metering/index.ts',
      'modules/platform/api/graphql/schema/resolvers.mutation.session.ts',
      'modules/platform/api/graphql/schema/resolvers.teamChat.ts',
    ]);
  });
});
