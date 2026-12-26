/** hadron-internal#216: the App-secret doors judge the caller before taking the App's locks, and the in-transaction gate still decides. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let ownerId: string, memberId: string, outsiderId: string, appId: string, secretId: string;
const context = (userId: string): Context => ({ db, userId, roles: [] } as unknown as Context);
const M = resolvers.Mutation as Record<string, (...args: any[]) => Promise<any>>;

const doors = {
  create: () => M.createSecret!({}, { ownerType: 'app', ownerRef: appId, name: 'fresh', kind: 'generic', value: 'v' }, context(outsiderId)),
  update: () => M.updateSecret!({}, { ref: secretId, protected: false }, context(memberId)),
  delete: () => M.deleteSecret!({}, { ref: secretId }, context(memberId)),
  protect: () => M.setSecretProtected!({}, { ref: secretId, protected: false }, context(memberId)),
};

/** Run `call` while another transaction holds the App row exclusively; 'BLOCKED' if it queues behind it. */
async function underRevoker(call: () => Promise<unknown>): Promise<any> {
  let release!: () => void, locked!: () => void;
  const hold = new Promise<void>((r) => { release = r; }), ready = new Promise<void>((r) => { locked = r; });
  const revoker = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM apps WHERE id = ${appId} FOR UPDATE`;
    locked();
    await hold;
  }, { timeout: 30_000 });
  await ready;
  try {
    const pending = call().then(() => 'ALLOWED' as const, (e: unknown) => e);
    return await Promise.race([pending, new Promise((r) => setTimeout(() => r('BLOCKED'), 2000))]);
  } finally {
    release();
    await revoker;
  }
}

beforeEach(async () => {
  process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
  process.env.SECRET_ROOT_KEY = '22'.repeat(32);
  await cleanDb(db);
  [ownerId, memberId, outsiderId] = await Promise.all([0, 1, 2].map(async () => (await db.user.create({ data: { email: `${generateId()}@t216.test` } })).id));
  appId = (await db.app.create({ data: { name: 'Doors', ownerUserId: ownerId, urn: `${generateId().toLowerCase()}:doors` } })).id;
  await db.appMember.create({ data: { appId, userId: memberId, role: 'reader' } });
  secretId = (await M.createSecret!({}, { ownerType: 'app', ownerRef: appId, name: 'held', kind: 'generic', value: 'v' }, context(ownerId))).id;
});

describe.each(Object.entries(doors))('%s door: a refused caller takes no lock on the App', (_name, door) => {
  it('answers the refusal while a revoker holds the App row, the same refusal as with the row free', async () => {
    const free = await door().then(() => 'ALLOWED', (e: any) => e);
    expect(free).toMatchObject({ extensions: { code: expect.any(String) } });
    const held = await underRevoker(door);
    expect(held).not.toBe('BLOCKED');
    expect(held).toMatchObject({ message: free.message, extensions: { code: free.extensions.code } });
  });
});

/** The first pass never decides: a caller it admits is judged again in the transaction, so a membership removed in between refuses. */
const admittedThenRevoked = {
  create: (c: Context) => M.createSecret!({}, { ownerType: 'app', ownerRef: appId, name: 'late', kind: 'generic', value: 'v' }, c),
  update: (c: Context) => M.updateSecret!({}, { ref: secretId, value: 'next' }, c),
  delete: (c: Context) => M.deleteSecret!({}, { ref: ownSecretId }, c),
  protect: (c: Context) => M.setSecretProtected!({}, { ref: ownSecretId, protected: true }, c),
};
let ownSecretId: string;
describe.each(Object.entries(admittedThenRevoked))('%s door: the in-transaction gate stays the authority', (_name, door) => {
  it('refuses a member whose membership ends after the first pass', async () => {
    ownSecretId = (await M.createSecret!({}, { ownerType: 'app', ownerRef: appId, name: 'mine', kind: 'generic', value: 'v' }, context(memberId))).id;
    // The membership ends when the transaction takes its row lock on the App: after the first pass, before the gate in the transaction.
    let revoked = false;
    const text = (q: unknown) => JSON.stringify((q as any)?.strings ?? (q as any)?.sql ?? q);
    const revoking = new Proxy(db, { get: (target, prop, recv) => prop !== '$transaction' ? Reflect.get(target, prop, recv)
      : (cb: (tx: any) => Promise<unknown>, ...rest: unknown[]) => (target as any).$transaction((tx: any) => cb(new Proxy(tx, { get: (t2, p2, r2) => {
        const v = Reflect.get(t2, p2, r2);
        if ((p2 !== '$queryRaw' && p2 !== '$executeRaw') || typeof v !== 'function') return v;
        return async (q: unknown, ...a: unknown[]) => {
          if (!revoked && /FROM apps WHERE id = .*FOR SHARE/i.test(text(q).replace(/\\n|","/g, " "))) { revoked = true; await db.appMember.deleteMany({ where: { appId, userId: memberId } }); }
          return v.call(t2, q, ...a);
        };
      } })), ...rest) });
    // hadron-internal#222: the protect door is refused by its own gate, FORBIDDEN, not by whatever later step happens to throw: with
    // the in-transaction gate a no-op, a revoked member still ends in some other refusal, which any code string would accept.
    const refusal = _name === 'protect' ? 'FORBIDDEN' : expect.any(String);
    await expect(door({ db: revoking, userId: memberId, roles: [] } as unknown as Context)).rejects.toMatchObject({ extensions: { code: refusal } });
    expect(revoked).toBe(true); // the membership really ended between the first pass and the gate
  });
});
