/**
 * amalit-server#8929 (S9, items 1, 2 and 4) — the one cursor, the directory copy, and the jobs that keep them current.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { ensureFeedCursor } from './feedCursor.js';
import { pullFeed, pullFeedIfSilent } from './pullFeed.js';
import { CopiesStale, directoryCopy, refreshDirectory } from './directoryCopy.js';
import { DIRECTORY_REFRESH_INTERVAL_MS, FEED_CHECK_INTERVAL_MS, startDirectoryLoop, startFeedLoop } from '../jobs/feedJobs.js';
import { reserveRoot } from './rootClaims.js';
import { ageDirectory, ageWord, cursorOf, identityOf, joinFake, leaveFake, pendingLinkFor, setCursor, type JoinedFake } from '../test/registryFixture.js';

let ctx: JoinedFake;
const feedCalls = () => ctx.requests.filter((r) => r.startsWith('GET /v1/identities/changes'));
afterEach(() => { vi.useRealTimers(); leaveFake(); });

describe('the cursor (item 2)', () => {
  beforeEach(async () => {
    ctx = await joinFake();
    for (let i = 0; i < 7; i += 1) ctx.fake.blockIdentity(identityOf(i + 1), 'suspended');
  });

  it('an empty cursor is set from `last`, and the registry is then told once, with `since=last`', async () => {
    await ensureFeedCursor(db);
    expect(await cursorOf()).toBe(7);
    expect(feedCalls()).toEqual(['GET /v1/identities/changes', 'GET /v1/identities/changes?since=7']);
  });

  it('a server that already holds an identity starts at 0 and the pull applies what it missed (an upgrade drops no suspension)', async () => {
    const id = identityOf(3);
    await db.user.create({ data: { email: 'old@example.test', handle: 'oldholder', identityId: id } });
    await ensureFeedCursor(db);
    expect(await cursorOf()).toBe(0);
    expect(feedCalls()).toEqual([]);
    await pullFeed(db);
    expect((await db.user.findFirstOrThrow({ where: { identityId: id } })).registrySuspendedAt).not.toBeNull();
    expect(await cursorOf()).toBe(7);
  });

  it('a server whose only identity id is in a pending link also starts at 0', async () => {
    await pendingLinkFor(identityOf(2), 'only-pending');
    await ensureFeedCursor(db);
    expect(await cursorOf()).toBe(0);
    expect(feedCalls()).toEqual([]);
  });

  it('a set cursor makes no call', async () => {
    await setCursor(3);
    await ensureFeedCursor(db);
    expect(feedCalls()).toEqual([]);
    expect(await cursorOf()).toBe(3);
  });

  it('the cursor is set from `last` before the first claim: a fresh server\'s first `reserveRoot` sets it', async () => {
    const root = await import('../fill.js');
    root.fillFedSlots();
    const { authNeeds } = await import('../../auth/needs.js');
    await authNeeds.use('reserveRoot')('fresh-name');
    expect(await cursorOf()).toBe(7);
    const order = ctx.requests.map((r) => r.split('?')[0]);
    expect(order.indexOf('GET /v1/identities/changes')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('GET /v1/identities/changes')).toBeLessThan(order.indexOf('POST /v1/names/reserve'));
  });
});

describe('the directory copy (item 1)', () => {
  beforeEach(async () => { ctx = await joinFake(); });

  it('concurrent refreshes share one fetch', async () => {
    await Promise.all([refreshDirectory(db), refreshDirectory(db), refreshDirectory(db)]);
    expect(ctx.requests.filter((r) => r === 'GET /v1/directory').length).toBe(1);
  });

  it('refreshDirectory stores the copy; a 304 counts as fresh and moves only the fetch time', async () => {
    await refreshDirectory(db);
    const first = await db.registryState.findUniqueOrThrow({ where: { id: 1 } });
    expect(first.directoryEtag).toBeTruthy();
    await ageDirectory(120);
    const aged = (await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).directoryFetchedAt!;
    await refreshDirectory(db);
    const second = await db.registryState.findUniqueOrThrow({ where: { id: 1 } });
    expect(second.directoryEtag).toBe(first.directoryEtag);
    expect(second.directoryFetchedAt!.getTime()).toBeGreaterThan(aged.getTime());
    expect(ctx.requests.filter((r) => r === 'GET /v1/directory')).toHaveLength(2);
  });

  it('directoryCopy answers the stored copy, and throws COPIES_STALE when it is older or missing', async () => {
    await expect(directoryCopy(db, 300)).rejects.toMatchObject({ extensions: { code: 'COPIES_STALE' } });
    await refreshDirectory(db);
    expect((await directoryCopy(db, 300)).registryKeys.length).toBeGreaterThan(0);
    await ageDirectory(301);
    const err = await directoryCopy(db, 300).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CopiesStale);
    expect((err as CopiesStale).extensions.code).toBe('COPIES_STALE');
  });

  it('refreshes at boot and every 4 minutes, below the push route\'s 5-minute limit', async () => {
    expect(DIRECTORY_REFRESH_INTERVAL_MS).toBe(4 * 60 * 1000);
    expect(DIRECTORY_REFRESH_INTERVAL_MS).toBeLessThan(5 * 60 * 1000);
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearInterval', 'clearTimeout'] });
    const stop = startDirectoryLoop(db);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const fetches = () => ctx.requests.filter((r) => r === 'GET /v1/directory').length;
      // The timers are faked; the database and the fake registry are not, so a pass is waited for.
      await vi.waitFor(() => expect(fetches()).toBe(1)); // at boot
      await vi.advanceTimersByTimeAsync(DIRECTORY_REFRESH_INTERVAL_MS - 10);
      expect(fetches()).toBe(1);
      await vi.advanceTimersByTimeAsync(20);
      await vi.waitFor(() => expect(fetches()).toBe(2));
    } finally { stop(); }
  });
});

describe('the feed job (item 4)', () => {
  beforeEach(async () => {
    ctx = await joinFake();
    ctx.fake.blockIdentity(identityOf(1), 'suspended');
    await setCursor(0);
  });

  it('back from downtime: at boot the server pulls from its cursor until it reaches `last`', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearInterval', 'clearTimeout'] });
    const stop = startFeedLoop(db);
    try {
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(async () => expect(await cursorOf()).toBe(1));
      expect(feedCalls()[0]).toBe('GET /v1/identities/changes?since=0');
    } finally { stop(); }
    expect(FEED_CHECK_INTERVAL_MS).toBe(60 * 1000);
  });

  it('after 15 minutes of silence the job pulls; before that it does not', async () => {
    await ageWord(14 * 60);
    expect(await pullFeedIfSilent(db)).toBe(false);
    expect(feedCalls()).toEqual([]);
    await ageWord(16 * 60);
    expect(await pullFeedIfSilent(db)).toBe(true);
    expect(feedCalls()).toHaveLength(1);
    expect(await cursorOf()).toBe(1);
    // a pull is word from the registry: the silence is over
    expect(await pullFeedIfSilent(db)).toBe(false);
  });

  it('no word ever heard counts as silence', async () => {
    await ageWord(null);
    expect(await pullFeedIfSilent(db)).toBe(true);
  });
});
