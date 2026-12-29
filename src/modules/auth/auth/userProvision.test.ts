/**
 * #442: first-contact user provisioning under a lost unique race. The injected
 * P2002 tests are deterministic (the engine's own race can't be forced to
 * land on the catch); the concurrent tests prove the end state on a real DB.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { provisionEmailUser, resolveGithubUser, isUniqueViolationOn } from './userProvision.js';
import { RootNameTakenError, mintPrincipal } from '../lib/principal/mintPrincipal.js';

// Wrap the candidate generator (real implementation) so a test can occupy whatever it yielded last (amalit-server#8924: the
// sign-up paths take their handle from `handleCandidates` through the claim wrapper).
let lastHandle = '';
vi.mock('../lib/userHandle.js', async (orig) => {
  const real = await orig<typeof import('../lib/userHandle.js')>();
  return {
    ...real,
    handleCandidates: (...args: Parameters<typeof real.handleCandidates>) =>
      (async function* () {
        for await (const c of real.handleCandidates(...args)) {
          lastHandle = c;
          yield c;
        }
      })(),
  };
});

function p2002(target: unknown): Error {
  return Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: target === undefined ? {} : { target },
  });
}

/** `db` whose first `failures.length` interactive transactions throw before running the callback. */
function failingFirst(failures: Error[], before?: () => Promise<void>) {
  const calls = { n: 0 };
  const wrapped = new Proxy(db, {
    get(t, p) {
      if (p === '$transaction') {
        return (...args: unknown[]) => {
          const f = failures[calls.n++];
          if (f) return (before ? before() : Promise.resolve()).then(() => Promise.reject(f));
          return (t.$transaction as (...a: unknown[]) => unknown).apply(t, args);
        };
      }
      const v = Reflect.get(t, p, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  }) as typeof db;
  return { wrapped, calls };
}

const gh = (over: Partial<{ id: number; login: string; name: string | null }> = {}) => ({
  id: 4420001,
  login: 'racer442',
  name: 'Racer',
  avatar_url: 'https://example.test/a.png',
  ...over,
});

beforeEach(async () => {
  await cleanDb(db);
});

describe('isUniqueViolationOn', () => {
  it('matches only the named targets, in either spelling or as a constraint name', () => {
    expect(isUniqueViolationOn(p2002(['email']), ['email'])).toBe(true);
    expect(isUniqueViolationOn(p2002('users_email_key'), ['users_email_key'])).toBe(true);
    expect(isUniqueViolationOn(p2002(['handle']), ['email'])).toBe(false);
    expect(isUniqueViolationOn(p2002(undefined), ['email'])).toBe(false);
    expect(isUniqueViolationOn(Object.assign(new Error('x'), { code: 'P2003' }), ['email'])).toBe(false);
    expect(isUniqueViolationOn(null, ['email'])).toBe(false);
  });
});

describe('provisionEmailUser', () => {
  it('creates one user and one principal on first contact', async () => {
    const u = await provisionEmailUser(db, 'first@442.test');
    expect(u.email).toBe('first@442.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.principalId).not.toBeNull();
  });

  it('converges under concurrent first contacts: one user, one principal', async () => {
    const principalsBefore = await db.principal.count();
    const results = await Promise.all(Array.from({ length: 10 }, () => provisionEmailUser(db, 'conc@442.test')));
    expect(await db.principal.count()).toBe(principalsBefore + 1); // no orphan principal from a lost attempt
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(await db.user.count({ where: { email: 'conc@442.test' } })).toBe(1);
    const row = await db.user.findUniqueOrThrow({ where: { id: results[0].id } });
    expect(row.principalId).not.toBeNull();
    expect(await db.principal.count({ where: { id: row.principalId! } })).toBe(1);
  });

  it('retries the whole transaction once when the email unique is lost, and the retry is usable', async () => {
    // The winner appears after this call's read and before its create: the create loses, the retry's read finds the winner.
    let winnerId = '';
    const { wrapped, calls } = failingFirst([p2002(['email'])], async () => {
      winnerId = (await db.user.create({ data: { email: 'lost@442.test', handle: 'lostwin442', identityProvider: 'EMAIL' } })).id;
    });
    const u = await provisionEmailUser(wrapped, 'lost@442.test');
    expect(calls.n).toBe(2); // the failed create, then the retry reads the winner and gives it its principal in one transaction
    const winner = { id: winnerId };
    expect(u.id).toBe(winner.id);
    const row = await db.user.findUniqueOrThrow({ where: { id: winner.id } });
    expect(row.principalId).not.toBeNull(); // the principal mint ran in the committed retry
  });

  it('accepts the snake-case constraint name as the email unique', async () => {
    const { wrapped, calls } = failingFirst([p2002('users_email_key')], async () => {
      await db.user.create({ data: { email: 'snake@442.test', handle: 'snakewin442', identityProvider: 'EMAIL' } });
    });
    const u = await provisionEmailUser(wrapped, 'snake@442.test');
    expect(calls.n).toBe(2);
    expect(u.email).toBe('snake@442.test');
  });

  it('rethrows a P2002 on another unique, a missing target, and other codes: no retry', async () => {
    for (const err of [
      p2002(['githubId']), // (the handle unique is retried once now that the email path writes a handle: #8924)
      p2002(undefined),
      Object.assign(new Error('fk'), { code: 'P2003' }),
      new Error('boom'),
    ]) {
      const { wrapped, calls } = failingFirst([err]);
      await expect(provisionEmailUser(wrapped, 'other@442.test')).rejects.toBe(err);
      expect(calls.n).toBe(1);
    }
  });

  it('is bounded to one retry', async () => {
    // No winner exists, so the retry creates again and loses again: the second loss is thrown.
    const second = p2002(['email']);
    const { wrapped, calls } = failingFirst([p2002(['email']), second]);
    await expect(provisionEmailUser(wrapped, 'twice@442.test')).rejects.toBe(second);
    expect(calls.n).toBe(2);
  });
});

describe('resolveGithubUser', () => {
  it('#9058: concurrent claims of one no-id row by different ids: the row takes one id, and nobody signs in to a row holding another id', async () => {
    for (let round = 0; round < 5; round++) {
      await cleanDb(db);
      const seeded = await db.user.create({ data: { handle: `seed9058-${round}`, githubUsername: 'seed9058', roles: ['READER'] } });
      const ids = [905_901 + round * 10, 905_902 + round * 10, 905_903 + round * 10];
      const settled = await Promise.allSettled(ids.map((id) => resolveGithubUser(db, gh({ id, login: 'seed9058' }))));
      const claimedBy: number[] = [];
      for (const [i, r] of settled.entries()) {
        if (r.status !== 'fulfilled') continue; // a lost githubUsername race between two creates is a 500, never a crossed account
        const row = await db.user.findUniqueOrThrow({ where: { id: r.value.id } });
        expect(row.githubId).toBe(ids[i]);
        if (r.value.id === seeded.id) claimedBy.push(ids[i]);
      }
      expect(claimedBy.length).toBeLessThanOrEqual(1);
      const after = await db.user.findUniqueOrThrow({ where: { id: seeded.id } });
      expect(after.githubId === null || ids.includes(after.githubId)).toBe(true);
    }
  });

  it('creates one user and one principal on first contact', async () => {
    const u = await resolveGithubUser(db, gh());
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.githubId).toBe(4420001);
    expect(row.principalId).not.toBeNull();
  });

  it('converges under concurrent first contacts: one user, one principal', async () => {
    const principalsBefore = await db.principal.count();
    const results = await Promise.all(Array.from({ length: 10 }, () => resolveGithubUser(db, gh({ id: 4420002, login: 'conc442' }))));
    expect(await db.principal.count()).toBe(principalsBefore + 1); // no orphan principal from a lost attempt
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(await db.user.count({ where: { githubId: 4420002 } })).toBe(1);
    const row = await db.user.findUniqueOrThrow({ where: { id: results[0].id } });
    expect(row.principalId).not.toBeNull();
  });

  it.each([['githubId'], ['github_id'], ['users_github_id_key']])(
    'a lost githubId race (%s) retries once and runs the real update branch',
    async (target) => {
      const winner = await db.user.create({
        data: { githubId: 4420003, githubUsername: 'old442', name: 'Old', identityProvider: 'GITHUB' },
      });
      const { wrapped, calls } = failingFirst([p2002([target])]);
      const u = await resolveGithubUser(wrapped, gh({ id: 4420003, login: 'new442', name: 'New' }));
      expect(calls.n).toBe(2);
      expect(u.id).toBe(winner.id);
      const row = await db.user.findUniqueOrThrow({ where: { id: winner.id } });
      expect(row.githubUsername).toBe('new442'); // the update was applied, not swallowed
      expect(row.name).toBe('New');
      expect(row.principalId).not.toBeNull();
    },
  );

  it('rethrows other constraints and unknown targets without retrying', async () => {
    for (const err of [p2002(['githubUsername']), p2002(undefined), Object.assign(new Error('fk'), { code: 'P2003' })]) {
      const { wrapped, calls } = failingFirst([err]);
      await expect(resolveGithubUser(wrapped, gh({ id: 4420004, login: 'other442' }))).rejects.toBe(err);
      expect(calls.n).toBe(1);
    }
  });

  it('bounds the githubId retry to one', async () => {
    const second = p2002(['githubId']);
    const { wrapped, calls } = failingFirst([p2002(['githubId']), second]);
    await expect(resolveGithubUser(wrapped, gh({ id: 4420005, login: 'twice442' }))).rejects.toBe(second);
    expect(calls.n).toBe(2);
  });

  it('a free handle with a handle-target P2002 rethrows; the pool-name retry is once', async () => {
    await db.user.create({ data: { handle: 'taken442', identityProvider: 'GITHUB', githubId: 4420006 } });
    // P2002 on handle only retries when the handle IS taken; a free handle rethrows.
    const free = p2002(['handle']);
    const f = failingFirst([free]);
    await expect(resolveGithubUser(f.wrapped, gh({ id: 4420007, login: 'free442' }))).rejects.toBe(free);
    expect(f.calls.n).toBe(1);

    const pool = new RootNameTakenError('x');
    const p = failingFirst([pool]);
    await resolveGithubUser(p.wrapped, gh({ id: 4420008, login: 'pool442' }));
    expect(p.calls.n).toBe(2);
    const p2 = failingFirst([pool, pool]);
    await expect(resolveGithubUser(p2.wrapped, gh({ id: 4420009, login: 'pool2442' }))).rejects.toBe(pool);
    expect(p2.calls.n).toBe(2);
  });

  it('combined collisions stay finite: githubId race then pool race then githubId again rethrows', async () => {
    const again = p2002(['githubId']);
    const { wrapped, calls } = failingFirst([p2002(['githubId']), new RootNameTakenError('x'), again]);
    await expect(resolveGithubUser(wrapped, gh({ id: 4420010, login: 'combo442' }))).rejects.toBe(again);
    expect(calls.n).toBe(3);
  });

  describe('handle collision (the name is taken between generation and the insert)', () => {
    // Occupy the handle the helper generated last, in the principal pool, after generation and
    // before the transaction fails (so isHandleTaken sees it taken on every attempt).
    const occupy = (_login: string) => async () => {
      await mintPrincipal(db, { kind: 'user', name: lastHandle });
    };

    it.each([['handle'], ['lower(handle)'], ['users_handle_lower_uniq']])(
      'retries once with a new handle when the %s unique is lost and the name is occupied',
      async (target) => {
        const login = `hc${target.replace(/\W/g, '')}`.slice(0, 20).toLowerCase();
        const { wrapped, calls } = failingFirst([p2002([target])], occupy(login));
        const u = await resolveGithubUser(wrapped, gh({ id: 4420020 + target.length, login, name: null }));
        expect(calls.n).toBe(2);
        expect(u.handle).not.toBe(login);
      },
    );

    it('rethrows an unknown or unrelated target even though the name is occupied', async () => {
      for (const [i, err] of [p2002(undefined), p2002(['githubUsername']), Object.assign(new Error('x'), { code: 'P2002' })].entries()) {
        const login = `unk${i}442`;
        const { wrapped, calls } = failingFirst([err], occupy(login));
        await expect(resolveGithubUser(wrapped, gh({ id: 4420040 + i, login, name: null }))).rejects.toBe(err);
        expect(calls.n).toBe(1);
      }
    });

    it('an exhausted githubId retry cannot borrow the handle budget', async () => {
      const login = 'borrow442';
      const second = p2002(['githubId']);
      const { wrapped, calls } = failingFirst([p2002(['githubId']), second], occupy(login));
      await expect(resolveGithubUser(wrapped, gh({ id: 4420050, login, name: null }))).rejects.toBe(second);
      expect(calls.n).toBe(2);
    });

    it('a handle retry is bounded to one', async () => {
      const login = 'hbound442';
      const second = p2002(['handle']);
      const { wrapped, calls } = failingFirst([p2002(['handle']), second], occupy(login));
      await expect(resolveGithubUser(wrapped, gh({ id: 4420060, login, name: null }))).rejects.toBe(second);
      expect(calls.n).toBe(2);
    });

    it('mixed: handle collision, then a githubId race, then success', async () => {
      const login = 'mixed442';
      const { wrapped, calls } = failingFirst([p2002(['handle']), p2002(['githubId'])], occupy(login));
      const u = await resolveGithubUser(wrapped, gh({ id: 4420070, login, name: null }));
      expect(calls.n).toBe(3);
      expect(u.githubId).toBe(4420070);
    });
  });
});
