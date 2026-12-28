/** amalit-server#9061 (cor:aut:030:01 "Strong sign-ins"): the predicate's table. */
import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { isStrongSignIn, signInIsEnough, strongSignIns } from './strongSignIns.js';

beforeEach(async () => { await cleanDb(db); });

describe('one provider sign-in', () => {
  it.each([
    ['signup', true], ['provider_fresh_sign_in', true],
    ['emailed_link', false], ['email_match', false], ['merge', false], ['helped', false],
  ])('recorded %s is strong: %s, whatever made the account', (via, strong) => {
    for (const identityProvider of ['GOOGLE', 'EMAIL', null]) expect(isStrongSignIn(via, 'google', identityProvider)).toBe(strong);
  });

  it.each([undefined, 'unknown'])('with the record %s is strong only if its kind made the account', (via) => {
    expect(isStrongSignIn(via, 'google', 'GOOGLE')).toBe(true);
    for (const identityProvider of ['APPLE', 'GITHUB', 'EMAIL', 'APP', null]) expect(isStrongSignIn(via, 'google', identityProvider)).toBe(false);
  });
});

describe('what is enough for an account', () => {
  const account = (data: Record<string, unknown>) =>
    db.user.create({ data: { handle: `s-${randomBytes(6).toString('hex')}`, roles: [], ...data } });

  it('takes only a strong sign-in while there is one', async () => {
    const user = await account({ googleId: 'g', appleId: 'a', identityProvider: 'GOOGLE' });
    expect(await strongSignIns(db, user)).toEqual(['google']);
    expect(await Promise.all((['google', 'apple', 'email'] as const).map((m) => signInIsEnough(db, user, m)))).toEqual([true, false, false]);
  });

  it('takes an emailed link or a connected provider when there is none', async () => {
    const user = await account({ googleId: 'g', identityProvider: 'EMAIL' });
    expect(await strongSignIns(db, user)).toEqual([]);
    expect(await Promise.all((['google', 'email', 'apple'] as const).map((m) => signInIsEnough(db, user, m)))).toEqual([true, true, false]);
  });
});
