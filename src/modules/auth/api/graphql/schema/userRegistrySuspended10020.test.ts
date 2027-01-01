/**
 * amalit-server#10020 item (2) (BLIND F10 on #9895): `User.registrySuspended` on a list of users whose rows were selected without
 * `registrySuspendedAt` reads the column once for the whole list, not once per user.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, graphql } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { userRegistrySuspended } from './userRegistrySuspended.js';

/** A context on `db` that counts the reads of the `users` table it is asked for, by Prisma operation. */
function countingCtx(userId: string, roles: string[]) {
  const reads: string[] = [];
  const user = new Proxy(db.user, {
    get(target, op, receiver) {
      const value = Reflect.get(target, op, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { reads.push(String(op)); return (value as (...a: unknown[]) => unknown).apply(target, args); };
    },
  });
  const counted = new Proxy(db, { get: (target, prop, receiver) => (prop === 'user' ? user : Reflect.get(target, prop, receiver)) });
  const ctx = { workerCredential: null, db: counted, userId, roles, portalHumanUserId: userId, login: { method: 'email', at: Date.now() } } as unknown as AuthRequest;
  return { ctx, reads };
}

beforeEach(async () => { await cleanDb(db); });

describe('#10020 (2) User.registrySuspended on a list reads the column once', () => {
  it('ten users selected without the column, resolved together for a platform admin: one read of users, the right answer for each', async () => {
    const admin = await db.user.create({ data: { email: 'adm10020@example.test', handle: 'adm10020', roles: ['ADMIN'] } });
    const users = [];
    for (let i = 0; i < 10; i += 1) {
      users.push(await db.user.create({ data: { email: `u10020-${i}@example.test`, handle: `u10020-${i}`, registrySuspendedAt: i % 3 === 0 ? new Date() : null } }));
    }
    const { ctx, reads } = countingCtx(admin.id, ['ADMIN']);
    // GraphQL resolves the field of every item of a list before any of them answers: the same as calling them together.
    const answers = await Promise.all(users.map((u) => userRegistrySuspended({ id: u.id }, {}, ctx)));
    expect(answers).toEqual(users.map((_, i) => i % 3 === 0));
    expect(reads).toHaveLength(1);
  });

  it('under graphql-js execution: a list field of users without the column reads users once for the list', async () => {
    const admin = await db.user.create({ data: { email: 'adm10020g@example.test', handle: 'adm10020g', roles: ['ADMIN'] } });
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) ids.push((await db.user.create({ data: { email: `g10020-${i}@example.test`, handle: `g10020-${i}`, registrySuspendedAt: i === 2 ? new Date() : null } })).id);
    const schema = buildSchema('type User { id: ID! registrySuspended: Boolean } type Query { list: [User!]! }');
    const { ctx, reads } = countingCtx(admin.id, ['ADMIN']);
    const result = await graphql({
      schema, source: '{ list { id registrySuspended } }', contextValue: ctx,
      rootValue: { list: ids.map((id) => ({ id })) },
      fieldResolver: (source, args, context, info) => (info.parentType.name === 'User' && info.fieldName === 'registrySuspended'
        ? userRegistrySuspended(source as { id: string }, args, context as AuthRequest)
        : (source as Record<string, unknown>)[info.fieldName]),
    });
    expect(result.errors).toBeUndefined();
    expect((result.data as { list: Array<{ registrySuspended: boolean }> }).list.map((u) => u.registrySuspended)).toEqual(ids.map((_, i) => i === 2));
    expect(reads).toHaveLength(1);
  });

  it('a row that carries the column is not read again, and a caller who gets null causes no read', async () => {
    const admin = await db.user.create({ data: { email: 'adm10020b@example.test', handle: 'adm10020b', roles: ['ADMIN'] } });
    const u = await db.user.create({ data: { email: 'v10020@example.test', handle: 'v10020', registrySuspendedAt: new Date() } });
    const asAdmin = countingCtx(admin.id, ['ADMIN']);
    expect(await userRegistrySuspended(u, {}, asAdmin.ctx)).toBe(true);
    expect(asAdmin.reads).toEqual([]);
    const stranger = countingCtx('someone-else', ['READER']);
    expect(await userRegistrySuspended({ id: u.id }, {}, stranger.ctx)).toBeNull();
    expect(stranger.reads).toEqual([]);
  });

  it('a user id with no row answers false, the others in the same batch are unaffected', async () => {
    const admin = await db.user.create({ data: { email: 'adm10020c@example.test', handle: 'adm10020c', roles: ['ADMIN'] } });
    const u = await db.user.create({ data: { email: 'w10020@example.test', handle: 'w10020', registrySuspendedAt: new Date() } });
    const { ctx, reads } = countingCtx(admin.id, ['ADMIN']);
    expect(await Promise.all([userRegistrySuspended({ id: 'no-such-user' }, {}, ctx), userRegistrySuspended({ id: u.id }, {}, ctx)])).toEqual([false, true]);
    expect(reads).toHaveLength(1);
  });

  it('a failed read fails every ask of its batch with that error: no user of the list reads as not suspended', async () => {
    const admin = await db.user.create({ data: { email: 'adm10020f@example.test', handle: 'adm10020f', roles: ['ADMIN'] } });
    const a = await db.user.create({ data: { email: 'f10020a@example.test', handle: 'f10020a', registrySuspendedAt: new Date() } });
    const b = await db.user.create({ data: { email: 'f10020b@example.test', handle: 'f10020b' } });
    const { ctx } = countingCtx(admin.id, ['ADMIN']);
    const outage = new Error('the database is gone');
    const failing = new Proxy(ctx.db, {
      get: (target, prop, receiver) => (prop === 'user'
        ? new Proxy(target.user, { get: (u, op, r) => (op === 'findMany' ? () => Promise.reject(outage) : Reflect.get(u, op, r)) })
        : Reflect.get(target, prop, receiver)),
    });
    const onFailing = { ...ctx, db: failing } as AuthRequest;
    const answers = await Promise.allSettled([userRegistrySuspended({ id: a.id }, {}, onFailing), userRegistrySuspended({ id: b.id }, {}, onFailing)]);
    expect(answers).toEqual([{ status: 'rejected', reason: outage }, { status: 'rejected', reason: outage }]);
  });
});
