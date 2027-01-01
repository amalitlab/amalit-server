/**
 * #9605 (slice 1 of #1793; ruling 0167, Holger 2026-11-05): `recordAppAction` and the root tasks of `createAgentTask` and
 * `createAgentTasks` are admitted by the shared limiter in the WRITES class. LOG_ONLY counts and never refuses; an unreadable
 * policy serves the write (the fail-open rule of the 2026-10-31 condition on #1793). The count is per principal, one unit per
 * root task: a batch of N root tasks counts as N single calls, a sub-task is not charged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { assertRateReadiness } from '../../../auth/lib/rateLimit/index.js';
import { DEFAULTS } from '../../../auth/lib/rateLimit/config.js';
import { atRateBoundary, RATE_BOUNDARY_CROSS_MS, RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../../../../shared/test/rateWindow.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { TaskWarningsContext as Context } from '../../../proj/api/graphql/schema/resolvers.taskWarnings.js';

const M = resolvers.Mutation as any;
const INFO = { path: { key: 'createAgentTasks', prev: undefined, typename: 'Mutation' } };
let appId: string, ownerId: string, memberId: string, outsiderId: string;
// `view` is the database client the limiter reads its clock through: `db`, or the boundary-shifted view of `atRateBoundary`.
let view: typeof db = db;
const ctx = (userId = ownerId): Context => ({ workerCredential: null, db: view, userId, roles: ['READER'] });
const record = (c = ctx()) => M.recordAppAction({}, { appRef: appId, code: 'app.team.design.approved' }, c);
const single = (input: Record<string, unknown> = {}, c = ctx()) =>
  M.createAgentTask(null, { input: { appRef: appId, title: 'Single', source: 'https://example.test/s', ...input } }, c);
const item = (task: Record<string, unknown> = {}) => ({ task: { title: 'Batched', source: 'https://example.test/b', ...task } });
const batch = (tasks: unknown[], c = ctx()) => M.createAgentTasks(null, { appRef: appId, tasks }, c, INFO);

/** The WRITES units each principal has spent in the current window (one row per principal subject; the keyring has one key). */
async function spent(): Promise<number[]> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'WRITES', dimension: 'principal' } });
  return rows.map(r => Number(r.used)).sort((a, b) => a - b);
}
const total = async () => (await spent()).reduce((a, b) => a + b, 0);

/** The limiter's policy read fails as a store outage would (P1001): the one case the limiter serves instead of refusing. */
function policyUnreadable() {
  const real = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
  vi.spyOn(db, '$transaction').mockImplementation(((fn: unknown, opts: unknown) => {
    if (typeof fn !== 'function') return real(fn, opts);
    return real((tx: any) => (fn as (t: unknown) => unknown)(new Proxy(tx, { get(target, key) {
      if (key === 'rateLimitManifest') return { ...target.rateLimitManifest, findUnique: () => Promise.reject(Object.assign(new Error('store unavailable'), { code: 'P1001' })) };
      return Reflect.get(target, key);
    } })), opts);
  }) as never);
}
/** The WRITES class set to ENFORCING with the principal's budget at `limit` (a policy row change alone turns refusals on). */
const enforce = (limit: number) => db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: limit, enforcementMode: 'ENFORCING' } });

beforeEach(async () => {
  await cleanDb(db);
  await assertRateReadiness(db); // seeds the policy rows and the manifest
  ownerId = (await db.user.create({ data: { id: generateId(), name: 'Owner', handle: 'wl9605owner' } })).id;
  memberId = (await db.user.create({ data: { id: generateId(), name: 'Member', handle: 'wl9605member' } })).id;
  outsiderId = (await db.user.create({ data: { id: generateId(), name: 'Outsider', handle: 'wl9605outsider' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), ownerUserId: ownerId, name: 'Limited', urn: 'wl9605owner:team' } })).id;
  await db.appMember.create({ data: { appId, userId: memberId, role: 'member' } });
});
afterEach(() => { vi.restoreAllMocks(); view = db; });

// #9773, #9823: a test that reads `spent()` or spends the budget and then expects a refusal needs its calls in ONE WRITES window.
// 'controlled boundary' starts the sequence 1.5 s before a window boundary and pauses between the calls, so a test that does not
// hold its window straddles the boundary and splits its count over two bucket rows.
const phases = [['ordinary', false], ['controlled boundary', true]] as const;
async function startWindow(boundary: boolean) {
  view = boundary ? (await atRateBoundary(db, DEFAULTS.WRITES.windowSeconds)).db : db;
  // HOLD (#9823): the window is waited into here.
}
const pause = (boundary: boolean) => (boundary ? new Promise(r => setTimeout(r, RATE_BOUNDARY_CROSS_MS)) : undefined);

describe('#9605 recordAppAction in the WRITES class', () => {
  it.each(phases)('counts one unit per call, per principal (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await record();
    await pause(boundary);
    await record();
    await record(ctx(memberId));
    expect(await spent()).toEqual([1, 2]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each(phases)('LOG_ONLY never refuses: calls past the limit are served and still counted (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 1, enforcementMode: 'LOG_ONLY' } });
    for (let n = 0; n < 4; n++) {
      await expect(record()).resolves.toMatchObject({ eventId: expect.any(String) });
      await pause(boundary && n === 1);
    }
    expect(await spent()).toEqual([4]);
    expect(await db.agentTeamEvent.count({ where: { appId, type: 'app.team.design.approved' } })).toBe(4);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call refused at the App gate is not charged', async () => {
    await expect(record(ctx(outsiderId))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    expect(await total()).toBe(0);
  });

  it.each([
    ['a code that does not name the App', { code: 'app.other.design.approved' }, 'APP_ACTION_CODE_INVALID'],
    ['a payload that is not an object', { payload: [] }, 'BAD_USER_INPUT'],
    ['a payload over 4 KiB', { payload: { x: 'x'.repeat(4089) } }, 'BAD_USER_INPUT'],
    // #9635: the reserved-key check (#5733) sits before the charge; JSON.parse makes an own `__proto__` key, as a request body does.
    ['a payload with the reserved key __proto__', { payload: JSON.parse('{"a":{"__proto__":1}}') }, 'JSON_KEY_RESERVED'],
  ])('a call refused for %s is not charged', async (_name, extra, code) => {
    await expect(M.recordAppAction({}, { appRef: appId, code: 'app.team.design.approved', ...extra }, ctx())).rejects.toMatchObject({ extensions: { code } });
    expect(await total()).toBe(0);
  });

  it('an unreadable policy serves the write and counts nothing', async () => {
    policyUnreadable();
    await expect(record()).resolves.toMatchObject({ eventId: expect.any(String) });
    vi.restoreAllMocks();
    expect(await total()).toBe(0);
  });
});

describe('#9605 root tasks in the WRITES class', () => {
  it.each(phases)('createAgentTask charges one unit for a root task, per principal (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await single();
    await pause(boundary);
    await single({}, ctx(memberId));
    await single({ title: 'Again' });
    expect(await spent()).toEqual([1, 2]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('createAgentTask charges nothing for a sub-task of an existing parent', async () => {
    const parent = await single({ title: 'Parent', assignee: { user: ownerId } });
    expect(await total()).toBe(1);
    await single({ title: 'Child', parentTaskRef: parent.id });
    await single({ title: 'Child 2', parentTaskRef: parent.id });
    expect(await total()).toBe(1);
  });

  it.each(phases)('a batch of N root tasks counts as N single calls (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await batch([item(), item(), item()]);
    await single({}, ctx(memberId));
    await pause(boundary);
    await single({}, ctx(memberId));
    await single({}, ctx(memberId));
    expect(await spent()).toEqual([3, 3]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a batch charges its root tasks only: sub-tasks of an existing parent are free', async () => {
    const parent = await single({ title: 'Parent', assignee: { user: ownerId } });
    const before = await total();
    await batch([item(), item({ parentTaskRef: parent.id }), item({ parentTaskRef: parent.id }), item()]);
    expect((await total()) - before).toBe(2);
  });

  it('a batch of sub-tasks only charges nothing', async () => {
    const parent = await single({ title: 'Parent', assignee: { user: ownerId } });
    const before = await total();
    await batch([item({ parentTaskRef: parent.id }), item({ parentTaskRef: parent.id })]);
    expect(await total()).toBe(before);
  });

  it.each(phases)('LOG_ONLY never refuses a batch past the limit (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 1, enforcementMode: 'LOG_ONLY' } });
    const made = await batch([item(), item(), item(), item()]);
    await pause(boundary);
    expect(made).toHaveLength(4);
    expect(await spent()).toEqual([4]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a call refused before its write is not charged', async () => {
    await expect(single({}, ctx(outsiderId))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    await expect(batch([item(), item()], ctx(outsiderId))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    expect(await total()).toBe(0);
  });

  it('a refusal raised inside the write transaction has been charged (admission comes before the write)', async () => {
    await expect(batch([item(), item({}), item({})].map((i, n) => (n === 1 ? { ...i, blockedByPositions: [2] } : i)))).rejects.toMatchObject({ extensions: { code: 'TASK_BLOCKER_CYCLE' } });
    expect(await db.agentTask.count({ where: { appId, handle: { not: 'AT0' } } })).toBe(0);
    expect(await total()).toBe(3);
  });

  it('an unreadable policy serves both task creators', async () => {
    policyUnreadable();
    await expect(single()).resolves.toMatchObject({ title: 'Single' });
    await expect(batch([item(), item()])).resolves.toHaveLength(2);
    vi.restoreAllMocks();
    expect(await total()).toBe(0);
  });
});

describe('#9605 ENFORCING (not set by this change; a policy row change alone turns it on)', () => {
  afterEach(() => { view = db; });

  it.each(phases)('recordAppAction past the budget is refused RATE_LIMITED and writes no event (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await enforce(1);
    await record();
    await pause(boundary);
    await expect(record()).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'WRITES' } });
    expect(await db.agentTeamEvent.count({ where: { appId, type: 'app.team.design.approved' } })).toBe(1);
    expect(await spent()).toEqual([1]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each(phases)('createAgentTask past the budget is refused and creates no task; a sub-task is still served (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    const parent = await single({ title: 'Parent', assignee: { user: ownerId } });
    await enforce(1);
    await pause(boundary);
    await expect(single({ title: 'Second root' })).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
    expect(await db.agentTask.count({ where: { appId, title: 'Second root' } })).toBe(0);
    await expect(single({ title: 'Child', parentTaskRef: parent.id })).resolves.toMatchObject({ title: 'Child' });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each(phases)('a batch of root tasks past the budget is refused whole and creates nothing (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await single();
    await enforce(1);
    await pause(boundary);
    await expect(batch([item(), item(), item()])).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
    expect(await db.agentTask.count({ where: { appId, handle: { not: 'AT0' } } })).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each(phases)('a batch that starts inside the budget is served whole and spends its full weight; the next call is refused (%s)', async (_n, boundary) => {
    await startWindow(boundary);
    await enforce(2);
    await expect(batch([item(), item(), item(), item()])).resolves.toHaveLength(4);
    expect(await spent()).toEqual([4]);
    await pause(boundary);
    await expect(single()).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
