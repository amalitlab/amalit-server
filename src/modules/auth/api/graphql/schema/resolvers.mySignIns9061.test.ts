/** amalit-server#9061: `mySignIns` is answered to the signed-in person, about themselves, and to nothing else. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';

const Q = resolvers.Query as any;
let ana: string;
let bea: string;
const ctx = (over: Partial<AuthRequest>): AuthRequest => ({ db, roles: ['READER'], ...over } as AuthRequest);

beforeEach(async () => {
  await cleanDb(db);
  ana = (await db.user.create({ data: { handle: 'ana9061', roles: [], appleId: 'ap-ana', email: 'ana@example.test' } })).id;
  bea = (await db.user.create({ data: { handle: 'bea9061', roles: [], googleId: 'go-bea' } })).id;
});

describe('mySignIns', () => {
  it('answers the person with their own providers only', async () => {
    expect((await Q.mySignIns({}, {}, ctx({ userId: ana }))).signIns.map((s: any) => s.provider)).toEqual(['APPLE']);
    expect((await Q.mySignIns({}, {}, ctx({ userId: bea }))).signIns.map((s: any) => s.provider)).toEqual(['GOOGLE']);
  });

  it.each([
    ['no user', () => ({})],
    ['an App key acting for the owner', () => ({ userId: ana, appId: 'some-app' })],
    ['an App key row', () => ({ userId: ana, appKeyId: 'k' })],
    ['a user API key', () => ({ userId: ana, apiKeyId: 'k' })],
    ['an impersonation session', () => ({ userId: ana, impersonation: { adminUserId: bea } })],
    ['a worker credential', () => ({ userId: ana, workerCredential: {} })],
  ])('refuses %s', async (_c, over) => {
    await expect(Q.mySignIns({}, {}, ctx(over() as Partial<AuthRequest>))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});
