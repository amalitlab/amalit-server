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
import { RATE_WINDOW_TEST_TIMEOUT_MS, assertBoundaryLeadReached, assertForcedPhaseHookBudget, forcedPhaseHookTimeoutMs, untilRateWindowRemaining, withinOneRateWindow } from '../../../../shared/test/rateWindow.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { TaskWarningsContext as Context } from '../../../proj/api/graphql/schema/resolvers.taskWarnings.js';

const M = resolvers.Mutation as any;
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
    ['an assignee who is not a member of the App', () => clone(root.id, { assignee: { user: outsiderId } }), null],
    ['a startBy after its finishBy', () => clone(root.id, { startBy: '2027-02-01T00:00:00Z', finishBy: '2027-01-01T00:00:00Z' }), null],
  ])('a clone refused inside the write transaction (%s) has been charged one unit, as createAgentTask', async (_name, run, code) => {
    const rejected = expect((run as () => Promise<unknown>)()).rejects;
    await (code ? rejected.toMatchObject({ extensions: { code } }) : rejected.toBeTruthy());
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

const BOUNDARY_LEAD_MS = 50; // less than one clone takes, so the second clone lands in the next window unless the guard sleeps past the boundary first
// Slack above the lead: a timer may wake a few ms early. Past the boundary the clock reads almost a whole window, far above it.
const LEAD_SLACK_MS = 25;
// Registered for the class's default window; the hook checks the window the database holds (#9832).
const HOOK_BUDGET_MS = forcedPhaseHookTimeoutMs(DEFAULTS.WRITES.windowSeconds);
/** Waits until BOUNDARY_LEAD_MS remain in the WRITES window and asserts it was reached; a longer window than the hook's budget fails by name. */
async function forceBoundaryLead(hookBudgetMs: number): Promise<void> {
  const { windowSeconds } = await db.rateLimitPolicy.findUniqueOrThrow({ where: { fieldClass: 'WRITES' }, select: { windowSeconds: true } });
  assertForcedPhaseHookBudget(hookBudgetMs, windowSeconds);
  assertBoundaryLeadReached(await untilRateWindowRemaining(db, windowSeconds, BOUNDARY_LEAD_MS), BOUNDARY_LEAD_MS, LEAD_SLACK_MS);
}

/**
 * #9792: the boundary itself. Each case starts with 50 ms left in the WRITES window, so the clones below
 * straddle the boundary unless `withinOneRateWindow` first sleeps past it: without that call the row reads [1, 3] for [4]
 * (the failure that blocked #9775). One row: the ENFORCING case's own set-up outlasts 50 ms, so it could not be pinned to straddle.
 */
describe('#9792 the clones start moments before a WRITES window boundary', () => {
  beforeEach(() => forceBoundaryLead(HOOK_BUDGET_MS), HOOK_BUDGET_MS);

  it('LOG_ONLY counts every clone in one bucket row', async () => {
    await withinOneRateWindow(db, 'WRITES');
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 1, enforcementMode: 'LOG_ONLY' } });
    for (let n = 0; n < 4; n++) await expect(clone(root.id, { title: `Copy ${n}` })).resolves.toMatchObject({ title: `Copy ${n}` });
    expect(await spent()).toEqual([4]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9832 the forced phase fails for the right reason', () => {
  it('a WRITES window longer than the hook budget fails by name, before any sleep', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { windowSeconds: 900 } });
    await expect(forceBoundaryLead(HOOK_BUDGET_MS)).rejects.toThrow(/needs a hook budget of 1810000 ms for a 900 s window; this hook has 130000 ms/);
  });
});
