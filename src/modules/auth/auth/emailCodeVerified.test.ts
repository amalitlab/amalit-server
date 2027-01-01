/**
 * amalit-server#8923 (S2b): `users.email_code_verified_at` is set only when a person completes a sign-in email this
 * server mailed (D-2026-12-25-003), and emptied when the address changes.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { orgMutations } from '../api/graphql/schema/resolvers.mutation.org.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';
import { authNeeds } from '../needs.js';
import { useMagicLink } from './email.js';
import { resolveAppleUser } from './apple.js';
import { resolveGoogleUser } from './google.js';
import { EmailStampRaceError, provisionEmailUser, resolveGithubUser } from './userProvision.js';

beforeEach(async () => { await cleanDb(db); });

const stampOf = async (id: string) =>
  (await db.user.findUniqueOrThrow({ where: { id }, select: { emailCodeVerifiedAt: true } })).emailCodeVerifiedAt;
const OLD = new Date('2020-01-01T00:00:00.000Z');
const stamped = (handle: string, email: string) =>
  db.user.create({ data: { handle, email, emailCodeVerifiedAt: OLD } });

describe('#8923 who sets the email-verified stamp', () => {
  it('a completed email sign-in stamps a new user', async () => {
    const user = await provisionEmailUser(db, 'new8923@example.test');
    const [{ age }] = await db.$queryRaw<Array<{ age: number }>>`
      SELECT EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - email_code_verified_at))::float8 AS age FROM users WHERE id = ${user.id}`;
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60);
  });

  it('refreshes the stamp of an existing user', async () => {
    const existing = await stamped('old8923', 'old8923@example.test');
    await provisionEmailUser(db, 'old8923@example.test');
    expect((await stampOf(existing.id))!.getTime()).toBeGreaterThan(OLD.getTime());
  });

  it('Google and Apple sign-ins never set it', async () => {
    const google = await resolveGoogleUser({
      sub: 'g-8923', email: 'g8923@example.test', emailVerified: true, name: 'G', picture: null, authTime: null,
    });
    const apple = await resolveAppleUser({ sub: 'a-8923', email: 'a8923@example.test', emailVerified: true, isPrivateEmail: false }, 'A');
    expect(google.email).toBe('g8923@example.test');
    expect(apple.email).toBe('a8923@example.test');
    expect(await stampOf(google.id)).toBeNull();
    expect(await stampOf(apple.id)).toBeNull();
  });

  it('a GitHub sign-in and an App-created user do not set it', async () => {
    const github = await resolveGithubUser(db, { id: 8923, login: 'gh8923', name: null, avatar_url: '' });
    const owner = await db.user.create({ data: { handle: 'owner8923' } });
    const app = await db.app.create({ data: { name: 'Stamp fixture', urn: 'app8923-owner:fixture', ownerUserId: owner.id } });
    const appUser = await orgMutations.createAppUser({}, { externalId: 'x-8923', name: 'Fixture' },
      { workerCredential: null, db, appId: app.id, roles: [] } as unknown as AuthRequest);
    expect(await stampOf(github.id)).toBeNull();
    expect(await stampOf(appUser.id)).toBeNull();
  });

  it('existing rows start empty', async () => {
    await db.$executeRaw`INSERT INTO users (id, handle, email, updated_at) VALUES ('u8923raw', 'raw8923', 'raw8923@example.test', now())`;
    expect(await stampOf('u8923raw')).toBeNull();
  });
});

describe('#8923 an address change empties the stamp', () => {
  it('the stamp is emptied when the address changes, by any statement', async () => {
    const [changed, removed] = [await stamped('c8923', 'c8923@example.test'), await stamped('r8923', 'r8923@example.test')];
    await db.$executeRaw`UPDATE users SET email = 'other8923@example.test' WHERE id = ${changed.id}`;
    await db.$executeRaw`UPDATE users SET email = NULL WHERE id = ${removed.id}`;
    expect(await stampOf(changed.id)).toBeNull();
    expect(await stampOf(removed.id)).toBeNull();
  });

  it('setting the same address again keeps the stamp', async () => {
    const user = await stamped('s8923', 's8923@example.test');
    await db.$executeRaw`UPDATE users SET email = 's8923@example.test' WHERE id = ${user.id}`;
    expect(await stampOf(user.id)).toEqual(OLD);
  });

  it('a statement that changes the address and sets a new stamp keeps the new stamp', async () => {
    const user = await stamped('n8923', 'n8923@example.test');
    const next = new Date('2021-02-03T04:05:06.000Z');
    await db.user.update({ where: { id: user.id }, data: { email: 'n2-8923@example.test', emailCodeVerifiedAt: next } });
    expect(await stampOf(user.id)).toEqual(next);
  });
});

// amalit-server#9595 (4) and (5), from #9399: the stamp is the last statement of the sign-in's transaction, and `spend` records the
// use of the sign-in link in the same one.
describe('#9595 the stamp and `opts.spend` on an existing account', () => {
  const marker = (id: string) => db.user.findUniqueOrThrow({ where: { id }, select: { googleId: true } }).then((u) => u.googleId);
  // A spend that leaves a trace in the transaction, so a rollback is visible.
  const spendWriting = (id: string, answer = true) => async (tx: Parameters<NonNullable<Parameters<typeof provisionEmailUser>[2]>['spend'] & {}>[0]) => {
    await (tx as typeof db).user.update({ where: { id }, data: { googleId: `spent-${id}` } });
    return answer;
  };

  it('failure after the spend: a stamp that matches no row is an error and rolls the spend back (the address changed after the read)', async () => {
    const user = await stamped('lost9595', 'lost9595@example.test');
    let spends = 0;
    const changeAddress = async (tx: Parameters<ReturnType<typeof spendWriting>>[0]) => {
      spends += 1;
      await (tx as typeof db).user.update({ where: { id: user.id }, data: { email: 'moved9595@example.test', googleId: 'spent-lost' } });
      return true;
    };
    // #9666: the race on both tries. The second `EmailStampRaceError` is thrown (one retry, as for the other races), nothing is kept.
    await expect(provisionEmailUser(db, 'lost9595@example.test', { spend: changeAddress })).rejects.toBeInstanceOf(EmailStampRaceError);
    expect(spends).toBe(2);
    expect(await marker(user.id)).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe('lost9595@example.test');
    expect((await stampOf(user.id))!.getTime()).toBe(OLD.getTime());
  });

  // #9666, BLIND P2 on #9671: the address change is COMMITTED by another connection between the sign-in's read and its stamp (on
  // the first try only), so the retry meets the change and its new read decides the outcome. The change runs as the spend's first
  // step, before the sign-in's transaction has touched the user row, so it takes no lock the change waits on. The spend is the real
  // one (`useMagicLink` on a stored link), so "the use of the link is recorded once" is the link's `used_at`.
  describe('#9666 the address changes (committed elsewhere) before the stamp, on the first try only', () => {
    const link = async (address: string, token: string) => {
      await db.emailVerificationToken.create({ data: { email: address, token, expiresAt: new Date(Date.now() + 600_000) } });
      return async () => (await db.emailVerificationToken.findUniqueOrThrow({ where: { token } })).usedAt;
    };
    const racing = (token: string, changeOnce: () => Promise<unknown>) => {
      const state = { spends: 0 };
      const spend = async (tx: Parameters<ReturnType<typeof spendWriting>>[0]) => {
        state.spends += 1;
        if (state.spends === 1) await changeOnce();
        return useMagicLink(token, tx as typeof db);
      };
      return { state, spend };
    };

    it('nobody holds the address now: one new account is created and stamped, the link is used once, the moved account is not stamped', async () => {
      const moved = await stamped('gone9666', 'gone9666@example.test');
      const usedAt = await link('gone9666@example.test', 'tok-gone9666');
      const users = await db.user.count();
      const { state, spend } = racing('tok-gone9666', () =>
        db.user.update({ where: { id: moved.id }, data: { email: 'elsewhere9666@example.test' } }));
      const answer = await provisionEmailUser(db, 'gone9666@example.test', { spend });
      expect(state.spends).toBe(2);
      expect(answer.id).not.toBe(moved.id);
      expect(answer.email).toBe('gone9666@example.test');
      expect(await db.user.count()).toBe(users + 1);
      expect(await stampOf(answer.id)).not.toBeNull();
      expect(await usedAt()).not.toBeNull();
      // The moved account: its address is the committed new one, and the address change emptied its stamp (#8923); nothing restamped it.
      expect((await db.user.findUniqueOrThrow({ where: { id: moved.id } })).email).toBe('elsewhere9666@example.test');
      expect(await stampOf(moved.id)).toBeNull();
    });

    it('another account holds the address now: that account is signed in and stamped, the link is used once, the moved one is not stamped', async () => {
      const moved = await stamped('was9666', 'held9666@example.test');
      const holder = await db.user.create({ data: { handle: 'now9666', email: 'before9666@example.test' } });
      const usedAt = await link('held9666@example.test', 'tok-held9666');
      const users = await db.user.count();
      const { state, spend } = racing('tok-held9666', async () => {
        await db.user.update({ where: { id: moved.id }, data: { email: 'away9666@example.test' } });
        await db.user.update({ where: { id: holder.id }, data: { email: 'held9666@example.test' } });
      });
      const answer = await provisionEmailUser(db, 'held9666@example.test', { spend });
      expect(state.spends).toBe(2);
      expect(answer.id).toBe(holder.id);
      expect(await db.user.count()).toBe(users);
      expect(await stampOf(holder.id)).not.toBeNull();
      expect(await usedAt()).not.toBeNull();
      expect(await stampOf(moved.id)).toBeNull();
    });
  });

  it('#9666: a plain Error is not retried: it is thrown from the first try and nothing is kept', async () => {
    const user = await stamped('plain9666', 'plain9666@example.test');
    let spends = 0;
    const fails = async (tx: Parameters<ReturnType<typeof spendWriting>>[0]) => {
      spends += 1;
      await (tx as typeof db).user.update({ where: { id: user.id }, data: { googleId: 'spent-plain' } });
      throw new Error('the stamp matched no row (a plain Error, not the typed one)');
    };
    const failure = await provisionEmailUser(db, 'plain9666@example.test', { spend: fails }).then(() => null, (e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(EmailStampRaceError);
    expect(spends).toBe(1);
    expect(await marker(user.id)).toBeNull();
    expect((await stampOf(user.id))!.getTime()).toBe(OLD.getTime());
  });

  it('a spend that answers false throws MagicLinkSpentError, stamps nothing and keeps nothing it wrote', async () => {
    const user = await stamped('refused9595', 'refused9595@example.test');
    await expect(provisionEmailUser(db, 'refused9595@example.test', { spend: spendWriting(user.id, false) }))
      .rejects.toMatchObject({ name: 'MagicLinkSpentError' });
    expect(await marker(user.id)).toBeNull();
    expect((await stampOf(user.id))!.getTime()).toBe(OLD.getTime());
  });

  it('a spend that answers true stamps, and the spend and the stamp commit together', async () => {
    const user = await stamped('ok9595', 'ok9595@example.test');
    const answer = await provisionEmailUser(db, 'ok9595@example.test', { spend: spendWriting(user.id) });
    expect(answer.id).toBe(user.id);
    expect(await marker(user.id)).toBe(`spent-${user.id}`);
    expect((await stampOf(user.id))!.getTime()).toBeGreaterThan(OLD.getTime());
  });

  it('on a joined server the spend and the stamp commit, and no principal is made for the existing account', async () => {
    const user = await stamped('joined9595', 'joined9595@example.test');
    authNeeds.provide('registryMode', 'fed', () => 'registry');
    try {
      const principals = await db.principal.count();
      await provisionEmailUser(db, 'joined9595@example.test', { spend: spendWriting(user.id) });
      expect(await marker(user.id)).toBe(`spent-${user.id}`);
      expect((await stampOf(user.id))!.getTime()).toBeGreaterThan(OLD.getTime());
      expect(await db.principal.count()).toBe(principals);
      expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).principalId).toBeNull();
    } finally {
      authNeeds.provide('registryMode', 'fed', () => 'island');
    }
  });
});
