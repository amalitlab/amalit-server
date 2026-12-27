/** amalit-server#9061: the sign-in paths that already connect or erase a provider keep the record. */
import type { User } from '../../../../generated/prisma/index.js';
import { planUserMerge } from './mergeUsersPlan.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolveGoogleUser } from '../../auth/google.js';
import { resolveAppleUser } from '../../auth/apple.js';
import { mergeUsers } from '../../test/mergeConsent.js';
import { deleteUserAccount } from './deleteUser.js';

const via = async (userId: string) =>
  (await db.providerSignInRecord.findMany({ where: { userId }, orderBy: { provider: 'asc' } })).map((r) => [r.provider, r.addedVia]);
const google = (sub: string, email: string | null) => ({ sub, email, emailVerified: !!email, name: null, picture: null, authTime: null });
const apple = (sub: string, email: string | null) => ({ sub, email, emailVerified: !!email, isPrivateEmail: false });

beforeEach(async () => { await cleanDb(db); });

describe('how a sign-in came to the account', () => {
  it('records the sign-in an account was made with', async () => {
    const g = await resolveGoogleUser(google('g-new', null));
    const a = await resolveAppleUser(apple('a-new', null), null);
    expect(await via(g.id)).toEqual([['google', 'signup']]);
    expect(await via(a.id)).toEqual([['apple', 'signup']]);
  });

  it('records a matching email address', async () => {
    const id = (await db.user.create({ data: { handle: 'match9061', roles: [], email: 'match@example.test' } })).id;
    await resolveGoogleUser(google('g-m', 'match@example.test'));
    await resolveAppleUser(apple('a-m', 'match@example.test'), null);
    expect(await via(id)).toEqual([['apple', 'email_match'], ['google', 'email_match']]);
  });

  it('writes nothing for an ordinary sign-in of an existing provider account', async () => {
    const id = (await db.user.create({ data: { handle: 'old9061', roles: [], googleId: 'g-old' } })).id;
    await resolveGoogleUser(google('g-old', null));
    expect(await via(id)).toEqual([]);
  });
});

describe('merge and erasure', () => {
  it('a sign-in that comes with a merge is recorded as such, and the source keeps none', async () => {
    const source = (await db.user.create({ data: { handle: 'src9061', roles: [], googleId: 'g-src', appleId: 'a-src' } })).id;
    const target = (await db.user.create({ data: { handle: 'tgt9061', roles: [], appleId: 'a-tgt' } })).id;
    await db.providerSignInRecord.createMany({ data: [
      { userId: source, provider: 'google', addedVia: 'signup' },
      { userId: source, provider: 'apple', addedVia: 'signup' },
      { userId: target, provider: 'apple', addedVia: 'signup' },
    ] });
    await mergeUsers(db, { sourceUserId: source, targetUserId: target });
    expect(await via(target)).toEqual([['apple', 'signup'], ['google', 'merge']]);
    expect(await via(source)).toEqual([]);
  });

  // An older sign-in with no record is strong only if its kind made the account. A merge must not supply that kind.
  it('a merge gives no identityProvider to an account that already has a provider sign-in of its own', () => {
    const blank = { handle: 'b', githubId: null, githubUsername: null, googleId: null, appleId: null, identityProvider: null } as unknown as User;
    const source = { ...blank, identityProvider: 'APPLE' as const };
    expect(planUserMerge(source, { ...blank, appleId: 'a-own' }).targetData.identityProvider).toBeNull();
    expect(planUserMerge(source, blank).targetData.identityProvider).toBe('APPLE');
  });

  it('erasing the account erases its records', async () => {
    const id = (await db.user.create({ data: { handle: 'gone9061', roles: [], googleId: 'g-gone' } })).id;
    await db.providerSignInRecord.create({ data: { userId: id, provider: 'google', addedVia: 'signup' } });
    await deleteUserAccount(db, { targetUserId: id, actorUserId: id });
    expect(await via(id)).toEqual([]);
  });
});
