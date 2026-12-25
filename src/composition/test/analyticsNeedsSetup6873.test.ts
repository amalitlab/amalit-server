/**
 * hadron-server#6873: the test setup fills `analytics`' slot `requestCountsAsActivity` as the composition does
 * (`src/composition/test/registerHooks.ts`).
 *
 * This file loads nothing of the composition's hooks, so what it reads is what the setup provided: a test that never
 * loads the server still has `platform`'s judgment behind every usage row. With the setup's filler missing, the
 * recorder's write would fail on the empty required slot and be swallowed, and no usage row would be written.
 */
import { describe, expect, it, vi } from 'vitest';
import { analyticsNeeds } from '../../modules/analytics/needs.js';

describe("the test setup fills analytics' slot requestCountsAsActivity", () => {
  it("under the composition's name", () => {
    expect(analyticsNeeds.providers()).toEqual({ requestCountsAsActivity: ['platform'] });
    expect(analyticsNeeds.unfilled()).toEqual([]);
  });

  it("with platform's judgment: no session, or a client with no session table, does not count; a live owned session does", async () => {
    const judge = analyticsNeeds.use('requestCountsAsActivity');
    expect(await judge({}, { workerCredential: null, userId: 'u1' }, null)).toBe(false);
    expect(await judge({}, { workerCredential: null, userId: 'u1' }, 's1')).toBe(false);

    const { attributedRequestActivity } = await import('../../modules/platform/lib/requestActivity.js');
    const now = new Date('2026-12-17T09:00:00Z');
    // A session the user owns, touched a second ago: live by every idle window.
    const touched = new Date(now.getTime() - 1_000);
    const session = {
      userId: 'u1', appId: null, type: 'DEVELOPER', startedAt: touched, updatedAt: touched,
      autoExpiredAt: null, endedAt: null, deletedAt: null, expiresAt: null, launchOperationId: null,
    };
    // The client as the judgment reads it: the session row, then the session's last counted event (none).
    const db = {
      session: { findUnique: vi.fn(async () => session) },
      usageEvent: {},
      $executeRaw: vi.fn(async () => 0),
      $queryRaw: vi.fn(async () => []),
    };
    expect(await attributedRequestActivity(db, { workerCredential: null, userId: 'u1' }, 's1', { at: now })).toBe(true);
    expect(await judge(db, { workerCredential: null, userId: 'u1' }, 's1', { at: now })).toBe(true);
    // Someone else's session never counts (the ownership half of the judgment).
    expect(await judge(db, { workerCredential: null, userId: 'u2' }, 's1', { at: now })).toBe(false);
  });
});
