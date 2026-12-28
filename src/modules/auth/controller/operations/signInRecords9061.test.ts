/** amalit-server#9061: the sign-in paths that already connect or erase a provider keep the record. */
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

  it('writes nothing on the account that holds a matching email address: the sign-in gets its own', async () => {
    const id = (await db.user.create({ data: { handle: 'match9061', roles: [], email: 'match@example.test' } })).id;
    const g = await resolveGoogleUser(google('g-m', 'match@example.test'));
    const a = await resolveAppleUser(apple('a-m', 'match@example.test'), null);
    expect(await via(id)).toEqual([]);
    expect(await via(g.id)).toEqual([['google', 'signup']]);
    expect(await via(a.id)).toEqual([['apple', 'signup']]);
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
    // Both accounts hold a strong sign-in (a signup record): each approves with one (#9133: written out, not derived).
    await mergeUsers(db, { sourceUserId: source, targetUserId: target, approvalMethods: { source: 'google', target: 'apple' } });
    expect(await via(target)).toEqual([['apple', 'signup'], ['google', 'merge']]);
    expect(await via(source)).toEqual([]);
  });

  // An older sign-in with no record is strong only if its kind made the account. A merge must not supply that kind.
  it('a merge that fills identityProvider leaves the account\'s own older sign-in not strong, with no date', async () => {
    const source = (await db.user.create({ data: { handle: 'src9061b', roles: [], googleId: 'g-b', identityProvider: 'APPLE' } })).id;
    const target = (await db.user.create({ data: { handle: 'tgt9061b', roles: [], appleId: 'a-b' } })).id;
    await mergeUsers(db, { sourceUserId: source, targetUserId: target });
    // The fill itself is unchanged.
    expect((await db.user.findUniqueOrThrow({ where: { id: target } })).identityProvider).toBe('APPLE');
    expect(await via(target)).toEqual([['apple', 'merge'], ['google', 'merge']]);
    expect((await db.providerSignInRecord.findFirstOrThrow({ where: { userId: target, provider: 'apple' } })).addedAt).toBeNull();
  });

  it('a merge leaves an account that says what made it as it was', async () => {
    const source = (await db.user.create({ data: { handle: 'src9061c', roles: [], identityProvider: 'GOOGLE' } })).id;
    const target = (await db.user.create({ data: { handle: 'tgt9061c', roles: [], appleId: 'a-c', identityProvider: 'APPLE' } })).id;
    // The target made the account with Apple, so Apple is its strong sign-in; the source has none.
    await mergeUsers(db, { sourceUserId: source, targetUserId: target, approvalMethods: { target: 'apple' } });
    expect(await via(target)).toEqual([]);
  });

  it('erasing the account erases its records', async () => {
    const id = (await db.user.create({ data: { handle: 'gone9061', roles: [], googleId: 'g-gone' } })).id;
    await db.providerSignInRecord.create({ data: { userId: id, provider: 'google', addedVia: 'signup' } });
    await deleteUserAccount(db, { targetUserId: id, actorUserId: id });
    expect(await via(id)).toEqual([]);
  });
});
