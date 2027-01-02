/**
 * amalit-server#10054 (follow-ups of #10025, #10020 item 2), the `User.registrySuspended` batch:
 *
 * - A synchronous throw while the batch starts its read (in the `setImmediate`) fails every ask of that batch with the error (BLIND F1):
 *   it is not left uncaught, and no ask stays pending.
 * - A batch belongs to one request context (SECURITY F1): two contexts asking in the same turn read `users` once each, and each gets
 *   the answers of its own read.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { userRegistrySuspended } from './userRegistrySuspended.js';

/** An admin's context whose `users` reads go through `findMany`: each read is recorded with the ids it asked for. */
function adminCtx(adminId: string, findMany: (args: { where: { id: { in: string[] } } }) => unknown) {
  const user = new Proxy(db.user, { get: (target, op, receiver) => (op === 'findMany' ? findMany : Reflect.get(target, op, receiver)) });
  const onDb = new Proxy(db, { get: (target, prop, receiver) => (prop === 'user' ? user : Reflect.get(target, prop, receiver)) });
  return { workerCredential: null, db: onDb, userId: adminId, roles: ['ADMIN'], portalHumanUserId: adminId, login: { method: 'email', at: Date.now() } } as unknown as AuthRequest;
}

/** The asks' outcomes, or 'pending' for an ask that has not settled within `ms`. */
async function settledWithin(asks: Array<Promise<unknown>>, ms = 1_000) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'pending'>((resolve) => { timer = setTimeout(() => resolve('pending'), ms); });
  try {
    return await Promise.race([Promise.allSettled(asks), late]);
  } finally { clearTimeout(timer); }
}

beforeEach(async () => { await cleanDb(db); });

describe('#10054 (3) a synchronous throw starting the batch read fails every ask of the batch', () => {
  it('findMany throws instead of rejecting: both asks reject with that error, none stays pending', async () => {
    const admin = await db.user.create({ data: { email: 'adm10054s@example.test', handle: 'adm10054s', roles: ['ADMIN'] } });
    const a = await db.user.create({ data: { email: 's10054a@example.test', handle: 's10054a', registrySuspendedAt: new Date() } });
    const b = await db.user.create({ data: { email: 's10054b@example.test', handle: 's10054b' } });
    const thrown = new Error('the client threw before it returned a promise');
    const ctx = adminCtx(admin.id, () => { throw thrown; });
    expect(await settledWithin([userRegistrySuspended({ id: a.id }, {}, ctx), userRegistrySuspended({ id: b.id }, {}, ctx)])).toEqual([
      { status: 'rejected', reason: thrown },
      { status: 'rejected', reason: thrown },
    ]);
  });

  it('the next batch of the same context reads again (the failed batch is not left in place)', async () => {
    const admin = await db.user.create({ data: { email: 'adm10054n@example.test', handle: 'adm10054n', roles: ['ADMIN'] } });
    const u = await db.user.create({ data: { email: 'n10054@example.test', handle: 'n10054', registrySuspendedAt: new Date() } });
    let throwNext = true;
    const ctx = adminCtx(admin.id, (args) => {
      if (throwNext) { throwNext = false; throw new Error('once'); }
      return db.user.findMany({ ...args, select: { id: true, registrySuspendedAt: true } });
    });
    expect(await settledWithin([userRegistrySuspended({ id: u.id }, {}, ctx)])).toEqual([{ status: 'rejected', reason: new Error('once') }]);
    expect(await userRegistrySuspended({ id: u.id }, {}, ctx)).toBe(true);
  });
});

describe('#10083 a throw in the read\'s success handler fails every ask of the batch', () => {
  it('findMany resolves to something that is not rows: both asks reject, none stays pending', async () => {
    const admin = await db.user.create({ data: { email: 'adm10083@example.test', handle: 'adm10083' , roles: ['ADMIN'] } });
    const a = await db.user.create({ data: { email: 'a10083@example.test', handle: 'a10083' } });
    const b = await db.user.create({ data: { email: 'b10083@example.test', handle: 'b10083' } });
    const ctx = adminCtx(admin.id, () => Promise.resolve(null));
    const outcome = await settledWithin([userRegistrySuspended({ id: a.id }, {}, ctx), userRegistrySuspended({ id: b.id }, {}, ctx)]);
    expect(outcome).not.toBe('pending');
    expect(outcome).toEqual([{ status: 'rejected', reason: expect.any(TypeError) }, { status: 'rejected', reason: expect.any(TypeError) }]);
  });
});

describe('#10054 (6) a batch is per request context', () => {
  it('two contexts asking in the same turn: two reads, each of its own ids, and each context gets its own read\'s answers', async () => {
    const admin = await db.user.create({ data: { email: 'adm10054c@example.test', handle: 'adm10054c', roles: ['ADMIN'] } });
    const u = await db.user.create({ data: { email: 'c10054@example.test', handle: 'c10054', registrySuspendedAt: new Date() } });
    const v = await db.user.create({ data: { email: 'c10054v@example.test', handle: 'c10054v' } });
    const readsOf: Record<'first' | 'second', string[][]> = { first: [], second: [] };
    // Each context answers from its own read: the first says u is suspended, the second says it is not (as a read at another moment could).
    const first = adminCtx(admin.id, (args) => { readsOf.first.push([...args.where.id.in].sort()); return Promise.resolve(args.where.id.in.map((id) => ({ id, registrySuspendedAt: id === u.id ? new Date() : null }))); });
    const second = adminCtx(admin.id, (args) => { readsOf.second.push([...args.where.id.in].sort()); return Promise.resolve(args.where.id.in.map((id) => ({ id, registrySuspendedAt: null }))); });
    const answers = await Promise.all([
      userRegistrySuspended({ id: u.id }, {}, first),
      userRegistrySuspended({ id: u.id }, {}, second),
      userRegistrySuspended({ id: v.id }, {}, second),
    ]);
    expect(answers).toEqual([true, false, false]);
    expect(readsOf.first).toEqual([[u.id]]);
    expect(readsOf.second).toEqual([[u.id, v.id].sort()]);
  });
});
