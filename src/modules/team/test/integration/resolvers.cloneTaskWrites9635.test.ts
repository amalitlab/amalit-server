/**
 * #9635 (follow-up of #9609, slice 1 of #1793): `cloneAgentTask` creates a task as `createAgentTask` does, so it is admitted
 * by the shared limiter in the WRITES class the same way: a root clone (the new task has no parent) is charged one unit, a
 * sub-task clone none. LOG_ONLY counts and never refuses, an unreadable policy serves the write, the count is per principal.
 * The charge sits after the checks that refuse the call, so a refused clone is never charged. ENFORCING and the numbers are
 * not set here: a policy row change alone turns them on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { assertRateReadiness } from '../../../auth/lib/rateLimit/index.js';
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
  it('a root clone (a root source) is charged one unit, per principal', async () => {
    await clone(root.id);
    await clone(root.id);
    await clone(root.id, null, ctx(memberId));
    expect(await spent()).toEqual([1, 2]);
  });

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
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 1, enforcementMode: 'LOG_ONLY' } });
    for (let n = 0; n < 4; n++) await expect(clone(root.id, { title: `Copy ${n}` })).resolves.toMatchObject({ title: `Copy ${n}` });
    expect(await spent()).toEqual([4]);
  });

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

  it('a refusal raised inside the write transaction has been charged, as for createAgentTask (a reserved key in the properties override)', async () => {
    // The properties are normalized by applyTaskCreate, in the write transaction, after the admission: the charge comes first.
    await expect(clone(root.id, { properties: JSON.parse('{"a":{"__proto__":1}}') })).rejects.toMatchObject({ extensions: { code: 'JSON_KEY_RESERVED' } });
    expect(await total()).toBe(1);
    expect(await db.agentTask.count({ where: { appId, handle: { not: 'AT0' } } })).toBe(2);
  });
});

describe('#9635 ENFORCING (not set by this change; a policy row change alone turns it on)', () => {
  it('a root clone past the budget is refused RATE_LIMITED and creates no task; a sub-task clone is still served', async () => {
    await enforce(1);
    await clone(root.id, { title: 'First copy' });
    await expect(clone(root.id, { title: 'Second copy' })).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'WRITES' } });
    expect(await db.agentTask.count({ where: { appId, title: 'Second copy' } })).toBe(0);
    await expect(clone(child.id, { title: 'Sub copy' })).resolves.toMatchObject({ title: 'Sub copy' });
  });
});
