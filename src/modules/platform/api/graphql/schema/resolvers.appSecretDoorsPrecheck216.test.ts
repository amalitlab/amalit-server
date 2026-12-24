/**
 * hadron-internal#216: a caller the App-secret gate refuses at create, updateSecret or deleteSecret locks nothing on
 * the App. A revoker holds the App row exclusively; a refused caller answers at once instead of queueing behind it.
 * The refusal itself is unchanged: the same answer with the row free and with it held.
 */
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
};

/** Run `call` while another transaction holds the App row exclusively (a revoker mid-flight); 'BLOCKED' if it queues behind it. */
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
