/**
 * amalit-server#8929 (S9, items 3 and 4) — applying a change, and pulling the feed. The feed's answers are scripted where the test
 * needs numbers the fake does not make (a restored registry raises its last number without a change; the installed fake has no
 * door for that), and the fake's own where it does not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegistryClientError } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { applyChanges } from './applyChange.js';
import { pullFeed } from './pullFeed.js';
import { refreshDirectory } from './directoryCopy.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import {
  ageWord, cursorOf, identityOf, joinFake, leaveFake, pendingLinkFor, scriptedFeed, setCursor, startPushApp, userWithIdentity,
  type JoinedFake,
} from '../test/registryFixture.js';

let ctx: JoinedFake;
const suspendedAt = async (id: string) => (await db.user.findFirstOrThrow({ where: { identityId: id } })).registrySuspendedAt;
const change = (seq: number, id: string, kind: 'suspended' | 'lifted' = 'suspended') => ({ seq, id, change: kind });
const feedRequests = () => ctx.requests.filter((r) => r.startsWith('GET /v1/identities/changes'));

afterEach(() => { vi.restoreAllMocks(); leaveFake(); });

describe('applyChanges (item 3)', () => {
  beforeEach(async () => { ctx = await joinFake(); });

  it('`suspended` sets the flag and flags every pending link of the id; `lifted` clears the flag and leaves the pending flag', async () => {
    const id = identityOf(1);
    await userWithIdentity(id, 'ap1');
    await pendingLinkFor(id, 'p1');
    await pendingLinkFor(id, 'p2');
    await applyChanges(db, [change(1, id)]);
    expect(await suspendedAt(id)).not.toBeNull();
    expect(await db.registryPendingLink.count({ where: { identityId: id, flaggedAt: { not: null } } })).toBe(2);
    await applyChanges(db, [change(2, id, 'lifted')]);
    expect(await suspendedAt(id)).toBeNull();
    expect(await db.registryPendingLink.count({ where: { identityId: id, flaggedAt: { not: null } } })).toBe(2); // the person asks for a new link
    expect(await cursorOf()).toBe(2);
  });

  it('a change for an id that is neither an account here nor a pending link stores only the cursor', async () => {
    await userWithIdentity(identityOf(1), 'ap2');
    await applyChanges(db, [change(7, identityOf(99))]);
    expect(await cursorOf()).toBe(7);
    expect(await db.user.count({ where: { registrySuspendedAt: { not: null } } })).toBe(0);
    expect(await db.registryPendingLink.count()).toBe(0);
  });

  it('a kind this code does not know stores the cursor and clears nothing (never read as `lifted`)', async () => {
    const id = identityOf(1);
    await userWithIdentity(id, 'unk1');
    await applyChanges(db, [change(1, id)]);
    await applyChanges(db, [{ seq: 2, id, change: 'noop' } as unknown as ReturnType<typeof change>]);
    expect(await suspendedAt(id)).not.toBeNull();
    expect(await cursorOf()).toBe(2);
  });

  it('a pull whose apply fails does not count as word from the registry', async () => {
    const id = identityOf(1);
    await userWithIdentity(id, 'wordfail');
    ctx.fake.blockIdentity(id, 'suspended');
    await setCursor(0);
    await ageWord(null);
    const spy = vi.spyOn(db.registryPendingLink, 'updateMany').mockRejectedValue(new Error('apply failed'));
    await expect(pullFeed(db)).rejects.toThrow('apply failed');
    spy.mockRestore();
    expect((await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).lastRegistryWordAt).toBeNull();
  });

  it('a change already behind the cursor writes nothing: a pull that applies 39 late cannot undo what 40 did (either order)', async () => {
    const id = identityOf(1);
    await userWithIdentity(id, 'late1');
    await pendingLinkFor(id, 'late-p');
    // 39 `suspended`, then 40 `lifted` (a push got there first); the pull applies 39 afterwards.
    await applyChanges(db, [change(39, id), change(40, id, 'lifted')]);
    expect(await suspendedAt(id)).toBeNull();
    await db.registryPendingLink.update({ where: { jti: 'late-p' }, data: { flaggedAt: null } });
    await applyChanges(db, [change(39, id)]);
    expect(await suspendedAt(id)).toBeNull();
    expect((await db.registryPendingLink.findUniqueOrThrow({ where: { jti: 'late-p' } })).flaggedAt).toBeNull(); // the pending flag is behind the cursor too
    expect(await cursorOf()).toBe(40);
    // the other way: 39 `lifted`, then 40 `suspended`; 39 arriving late must not lift it
    await applyChanges(db, [change(41, id, 'lifted'), change(42, id)]);
    expect(await suspendedAt(id)).not.toBeNull();
    await applyChanges(db, [change(41, id, 'lifted')]);
    expect(await suspendedAt(id)).not.toBeNull();
    expect(await cursorOf()).toBe(42);
  });

  it('applies in order, one transaction each: a failure leaves the cursor at the last one applied', async () => {
    const [a, b] = [identityOf(1), identityOf(2)];
    await userWithIdentity(a, 'ap3a');
    await userWithIdentity(b, 'ap3b');
    const real = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => (++calls === 2 ? Promise.reject(new Error('boom')) : real(...args))) as never);
    await expect(applyChanges(db, [change(1, a), change(2, b)])).rejects.toThrow('boom');
    expect(await cursorOf()).toBe(1);
    expect(await suspendedAt(a)).not.toBeNull();
    expect(await suspendedAt(b)).toBeNull();
  });
});

describe('pullFeed (item 4)', () => {
  it('applies the answer in order, whatever numbers are missing between them, then sets the cursor to `last`', async () => {
    const [a, b] = [identityOf(1), identityOf(2)];
    ctx = await joinFake(scriptedFeed(() => ({ changes: [change(39, a), change(40, a, 'lifted'), change(51, b)], last: 51 })));
    await userWithIdentity(a, 'pl1a');
    await userWithIdentity(b, 'pl1b');
    await setCursor(38);
    await pullFeed(db);
    expect(await suspendedAt(a)).toBeNull(); // 39 then 40: in order the flag ends cleared
    expect(await suspendedAt(b)).not.toBeNull();
    expect(await cursorOf()).toBe(51);
    expect(feedRequests()).toEqual(['GET /v1/identities/changes?since=38']);
  });

  it('a server at 38 and a feed raised to 50 with nothing to re-apply ends at 50 and stops', async () => {
    ctx = await joinFake(scriptedFeed(() => ({ changes: [], last: 50 })));
    await setCursor(38);
    await pullFeed(db);
    expect(await cursorOf()).toBe(50);
    expect(feedRequests()).toHaveLength(1);
  });

  it('`last` below the cursor: the pull stops and the cursor stays', async () => {
    ctx = await joinFake(scriptedFeed(() => ({ changes: [], last: 50 })));
    await setCursor(60);
    await pullFeed(db);
    expect(await cursorOf()).toBe(60);
    expect(feedRequests()).toHaveLength(1);
  });

  it('exactly 1,000 changes waiting: the second, empty answer ends the pull', async () => {
    ctx = await joinFake(scriptedFeed((since) => ({
      changes: since === 0 ? Array.from({ length: 1000 }, (_, i) => change(i + 1, identityOf(900_000 + i))) : [],
      last: 1000,
    })));
    await setCursor(0);
    await pullFeed(db);
    expect(await cursorOf()).toBe(1000);
    expect(feedRequests()).toEqual(['GET /v1/identities/changes?since=0', 'GET /v1/identities/changes?since=1000']);
  }, 60_000);

  it('a failure applying a change leaves the cursor at the last one applied, and `last` is not stored', async () => {
    const [a, b] = [identityOf(1), identityOf(2)];
    ctx = await joinFake(scriptedFeed(() => ({ changes: [change(39, a), change(40, b)], last: 80 })));
    await userWithIdentity(a, 'pl5a');
    await userWithIdentity(b, 'pl5b');
    await setCursor(38);
    const real = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => (++calls === 2 ? Promise.reject(new Error('boom')) : real(...args))) as never);
    await expect(pullFeed(db)).rejects.toThrow('boom');
    expect(await cursorOf()).toBe(39);
  });

  it('touches the registry word, and throws when the registry cannot be reached', async () => {
    ctx = await joinFake();
    await setCursor(0);
    await ageWord(null);
    await pullFeed(db);
    expect((await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).lastRegistryWordAt).not.toBeNull();
    ctx.fake.setDown(true);
    await expect(pullFeed(db)).rejects.toBeInstanceOf(RegistryUnavailable);
  });

  it('with the real fake: 1,500 waiting changes come in two pages', async () => {
    ctx = await joinFake();
    await setCursor(0);
    // Blocking and unblocking one id makes one change each time.
    for (let i = 0; i < 1500; i += 1) {
      if (i % 2 === 0) ctx.fake.blockIdentity(identityOf(1), 'suspended'); else ctx.fake.unblockIdentity(identityOf(1));
    }
    await pullFeed(db);
    expect(feedRequests()).toEqual(['GET /v1/identities/changes?since=0', 'GET /v1/identities/changes?since=1000']);
    expect(await cursorOf()).toBe(1500);
  }, 60_000);
});

describe('a push that leaves a gap goes through the feed (items 4 and 5)', () => {
  let app: Awaited<ReturnType<typeof startPushApp>>;
  const [a, b] = [identityOf(1), identityOf(2)];
  const scripted = () => scriptedFeed((since) => ({
    changes: [change(39, a), change(40, a, 'lifted'), change(51, b)].filter((c) => c.seq > since), last: 51,
  }));
  beforeEach(async () => {
    ctx = await joinFake(scripted());
    await userWithIdentity(a, 'gp-a');
    await userWithIdentity(b, 'gp-b');
    await setCursor(38);
    await refreshDirectory(db);
    app = await startPushApp();
  });
  afterEach(async () => { await app.close(); });

  const push51 = async () => app.post({ changes: [await ctx.fake.forgeChange({ seq: 51, id: b, change: 'suspended' })] });

  it('a server at 38 gets a push of 51: the real seqStep says gap; the pull applies 39, 40 and 51; the answer is 204', async () => {
    expect((await push51()).status).toBe(204);
    expect(await suspendedAt(b)).not.toBeNull();
    expect(await cursorOf()).toBe(51);
    expect(feedRequests()).toEqual(['GET /v1/identities/changes?since=38']);
  });

  it('applying 51 fails: the cursor stays at 40, the push gets 503, and the next pull applies 51', async () => {
    const real = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    const spy = vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => (++calls === 3 ? Promise.reject(new Error('boom')) : real(...args))) as never);
    expect((await push51()).status).toBe(503);
    expect(await cursorOf()).toBe(40);
    expect(await suspendedAt(b)).toBeNull();
    spy.mockRestore();
    await pullFeed(db);
    expect(await suspendedAt(b)).not.toBeNull();
    expect(await cursorOf()).toBe(51);
  });
});
