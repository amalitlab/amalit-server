/**
 * #9635 (follow-up of #9609, slice 1 of #1793): `cloneAgentTask` creates a task as `createAgentTask` does, so it is admitted
 * by the shared limiter in the WRITES class the same way: a root clone (the new task has no parent) is charged one unit, a
 * sub-task clone none. LOG_ONLY counts and never refuses, an unreadable policy serves the write, the count is per principal.
 * The charge sits after the checks that refuse the call before the write transaction, so a clone refused there is never charged. ENFORCING and the numbers are
 * not set here: a policy row change alone turns them on. For Holger's ENFORCING ruling on WRITES: a call refused inside the write
 * transaction (a membership, date or reserved-key refusal found by applyTaskCreate) is charged, so a caller can spend a principal's
 * budget on refusals; the create doors do the same (#9605).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { assertRateReadiness } from '../../../auth/lib/rateLimit/index.js';
import { DEFAULTS } from '../../../auth/lib/rateLimit/config.js';
import { forcedPhaseHookTimeoutMs, RATE_WINDOW_TEST_TIMEOUT_MS, untilRateWindowRemaining, withinOneRateWindow } from '../../../../shared/test/rateWindow.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { TaskWarningsContext as Context } from '../../../proj/api/graphql/schema/resolvers.taskWarnings.js';

const M = resolvers.Mutation as any;
const DAY_MS = 24 * 60 * 60 * 1000;
let appId: string, ownerId: string, memberId: string, outsiderId: string;
const ctx = (userId = ownerId): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const single = (input: Record<string, unknown> = {}, c = ctx()) =>
  M.createAgentTask(null, { input: { appRef: appId, title: 'Source', source: 'https://example.test/s', ...input } }, c);
const clone = (taskRef: string, input: Record<string, unknown> | null = null, c = ctx()) => M.cloneAgentTask(null, { taskRef, input }, c);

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
const enforce = (limit: number) => db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: limit, enforcementMode: 'ENFORCING' } });

let root: { id: string };
let child: { id: string };
beforeEach(async () => {
  await cleanDb(db);
  await assertRateReadiness(db);
  ownerId = (await db.user.create({ data: { id: generateId(), name: 'Owner', handle: 'wl9635owner' } })).id;
  memberId = (await db.user.create({ data: { id: generateId(), name: 'Member', handle: 'wl9635member' } })).id;
  outsiderId = (await db.user.create({ data: { id: generateId(), name: 'Outsider', handle: 'wl9635outsider' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), ownerUserId: ownerId, name: 'Limited', urn: 'wl9635owner:team' } })).id;
  await db.appMember.create({ data: { appId, userId: memberId, role: 'member' } });
  root = await single({ title: 'Root', assignee: { user: ownerId } });
  child = await single({ title: 'Child', parentTaskRef: root.id });
  await db.rateLimitBucket.deleteMany({}); // the sources are set up; count only the clones
});
afterEach(() => vi.restoreAllMocks());

describe('#9635 cloneAgentTask in the WRITES class', () => {
  // #9792: the cases that assert a count per window (`spent()`) or a refusal after a spend start inside one rate window, as the
  // rateClassCharge9611/9612/9613 files do: clones split by a window boundary read [1, 3] for [4], and a budget a boundary
  // resets does not refuse. The cases that read `total()` sum every window's row, so a boundary cannot change them; they are not wrapped.
  it('a root clone (a root source) is charged one unit, per principal', async () => {
    await withinOneRateWindow(db, 'WRITES');
    await clone(root.id);
    await clone(root.id);
    await clone(root.id, null, ctx(memberId));
    expect(await spent()).toEqual([1, 2]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a root clone of a sub-task source (parentTaskRef: null) is charged one unit', async () => {
    await clone(child.id, { parentTaskRef: null });
    expect(await total()).toBe(1);
  });

  it('a sub-task clone is not charged', async () => {
    await clone(child.id);
    await clone(root.id, { parentTaskRef: root.id });
    expect(await total()).toBe(0);
  });

  it('LOG_ONLY never refuses: clones past the limit are served and still counted', async () => {
    await withinOneRateWindow(db, 'WRITES');
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 1, enforcementMode: 'LOG_ONLY' } });
    for (let n = 0; n < 4; n++) await expect(clone(root.id, { title: `Copy ${n}` })).resolves.toMatchObject({ title: `Copy ${n}` });
    expect(await spent()).toEqual([4]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('an unreadable policy serves the clone and counts nothing', async () => {
    policyUnreadable();
    await expect(clone(root.id)).resolves.toMatchObject({ title: 'Root' });
    vi.restoreAllMocks();
    expect(await total()).toBe(0);
  });

  it.each([
    ['an unknown source', () => clone('AT0.99999'), 'TASK_NOT_FOUND'],
    ['a source the caller cannot read', () => clone(root.id, null, ctx(outsiderId)), 'TASK_NOT_FOUND'],
    ['an end-conditions override by a caller outside the owner chain', () => clone(root.id, { endConditions: ['TASK_ENDED'] }, ctx(memberId)), 'TASK_NOT_OWNER'],
    ['an override the create gates refuse (a blank title)', () => clone(root.id, { title: '   ' }), 'BAD_USER_INPUT'],
  ])('a clone refused for %s is not charged', async (_name, run, code) => {
    await expect((run as () => Promise<unknown>)()).rejects.toMatchObject({ extensions: { code } });
    expect(await total()).toBe(0);
  });

  // Ruling on #9635 (Xabat): a clone refused BEFORE the write transaction is never charged; one refused INSIDE it has been
  // charged one unit, as createAgentTask does and as #9605 pins. That is why this row is the opposite of the recordAppAction
  // reserved-key row in resolvers.writesLimiter9605.test.ts: there the check runs before the admission, here the clone's
  // properties are normalized by applyTaskCreate, inside the transaction, after it.
  it.each([
    ['a reserved key in the properties override', () => clone(root.id, { properties: JSON.parse('{"a":{"__proto__":1}}') }), 'JSON_KEY_RESERVED'],
    ['an assignee who is not a member of the App', () => clone(root.id, { assignee: { user: outsiderId } }), 'TASK_ASSIGNEE_INVALID'],
    // #9685: an owner who is no member is refused as the assignee is, with the owner's own code (resolveParty).
    ['an owner who is not a member of the App', () => clone(root.id, { owner: { user: outsiderId } }), 'TASK_OWNER_INVALID'],
    // #9855: both dates come from the clock, a startBy after a finishBy and both ahead of now. A fixed date goes stale: once it has passed,
    // the call is refused for "finishBy is in the past" (also BAD_USER_INPUT) and the row stops pinning start-after-finish. The message
    // names the check, so the row fails if another BAD_USER_INPUT refusal answers in its place.
    ['a startBy after its finishBy', () => clone(root.id, { startBy: new Date(Date.now() + 2 * DAY_MS).toISOString(), finishBy: new Date(Date.now() + DAY_MS).toISOString() }), 'BAD_USER_INPUT', 'finishBy is earlier than startBy'],
  ])('a clone refused inside the write transaction (%s) has been charged one unit, as createAgentTask', async (_name, run, code, message?: string) => {
    const rejected = expect((run as () => Promise<unknown>)()).rejects;
    await rejected.toMatchObject({ extensions: { code }, ...(message ? { message: expect.stringContaining(message) } : {}) });
    expect(await total()).toBe(1);
    expect(await db.agentTask.count({ where: { appId, handle: { not: 'AT0' } } })).toBe(2); // the clone was not written
  });
});

describe('#9635 ENFORCING (not set by this change; a policy row change alone turns it on)', () => {
  it('a root clone past the budget is refused RATE_LIMITED and creates no task; a sub-task clone is still served', async () => {
    await withinOneRateWindow(db, 'WRITES');
    await enforce(1);
    await clone(root.id, { title: 'First copy' });
    await expect(clone(root.id, { title: 'Second copy' })).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'WRITES' } });
    expect(await db.agentTask.count({ where: { appId, title: 'Second copy' } })).toBe(0);
    await expect(clone(child.id, { title: 'Sub copy' })).resolves.toMatchObject({ title: 'Sub copy' });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

/**
 * #9792: the boundary itself. Each case starts with 50 ms left in the WRITES window, so the clones below
 * straddle the boundary unless `withinOneRateWindow` first sleeps past it: without that call the row reads [1, 3] for [4]
 * (the failure that blocked #9775). One row: the ENFORCING case's own set-up outlasts 50 ms, so it could not be pinned to straddle.
 */
describe('#9792 the clones start moments before a WRITES window boundary', () => {
  const BOUNDARY_LEAD_MS = 50; // less than one clone takes, so the second clone lands in the next window unless the guard sleeps past the boundary first
  // #9832: the lead may land this much past the 50 ms (a timer fires a little early or late); a lead that was lost (the timer fired after the boundary) reads as a
  // whole window left, which this bound refuses by name instead of the case passing without ever crossing the boundary.
  const LEAD_SLACK_MS = 100;
  // #9832: the hook waits up to one window, so its budget is derived from the window it waits in (the WRITES default; the beforeEach checks the policy still says it).
  const WRITES_WINDOW_SECONDS = DEFAULTS.WRITES.windowSeconds;
  beforeEach(async () => {
    const { windowSeconds } = await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'WRITES' }, select: { windowSeconds: true } });
    expect(windowSeconds, `the hook budget is sized for a ${WRITES_WINDOW_SECONDS} s WRITES window; the policy says ${windowSeconds} s, so size it for that`).toBe(WRITES_WINDOW_SECONDS);
    const lead = await untilRateWindowRemaining(db, windowSeconds, BOUNDARY_LEAD_MS);
    expect(lead, `the lead was lost: ${lead} ms left in the window, need (0, ${BOUNDARY_LEAD_MS + LEAD_SLACK_MS}]`).toBeGreaterThan(0);
    expect(lead, `the lead was lost: ${lead} ms left in the window, need (0, ${BOUNDARY_LEAD_MS + LEAD_SLACK_MS}]`).toBeLessThanOrEqual(BOUNDARY_LEAD_MS + LEAD_SLACK_MS);
  }, forcedPhaseHookTimeoutMs(WRITES_WINDOW_SECONDS));

  it('LOG_ONLY counts every clone in one bucket row', async () => {
    await withinOneRateWindow(db, 'WRITES');
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 1, enforcementMode: 'LOG_ONLY' } });
    for (let n = 0; n < 4; n++) await expect(clone(root.id, { title: `Copy ${n}` })).resolves.toMatchObject({ title: `Copy ${n}` });
    expect(await spent()).toEqual([4]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
