/** #1631 PR1b slice 2 (cor:aut:040:09): the fresh-sign-in record, its same-browser confirm, and its consume. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import {
  confirmFreshSignIn, consumeFreshSignIn, recordIdpSignIn, startEmailSignIn, sweepFreshSignIns,
  type FreshSignInPurpose,
} from './freshSignIn.js';

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const BROWSER_A = h('browser-a');
const BROWSER_B = h('browser-b');
let alice: string;
let bob: string;

beforeEach(async () => {
  await cleanDb(db);
  alice = (await db.user.create({ data: { handle: 'fresh-alice', roles: [] } })).id;
  bob = (await db.user.create({ data: { handle: 'fresh-bob', roles: [] } })).id;
});

const consume = (browserNonceHash: string, actingUserId: string, purpose: FreshSignInPurpose = 'register', strong?: Parameters<typeof consumeFreshSignIn>[1]['strong']) =>
  db.$transaction((tx) => consumeFreshSignIn(tx, { browserNonceHash, actingUserId, purpose, ...(strong ? { strong } : {}) }));

/** Move a row's times back, past the guard, to simulate age. */
async function age(id: string, seconds: number) {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
    await tx.$executeRaw`UPDATE fresh_sign_ins SET
      created_at = created_at - make_interval(secs => ${seconds}),
      signed_in_at = signed_in_at - make_interval(secs => ${seconds}),
      confirmed_at = confirmed_at - make_interval(secs => ${seconds})
      WHERE id = ${id}`;
  });
}

describe('IdP leg', () => {
  it('records an unconfirmed row that consumes nothing until the same browser confirms it with the leg id', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    expect(legId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    expect(row).toMatchObject({ method: 'github', browserNonceHash: BROWSER_A, legHash: h(legId), confirmedAt: null });
    expect(row.signedInAt).not.toBeNull();
    expect(await consume(BROWSER_A, alice)).toBeNull();

    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(true);
    expect(await consume(BROWSER_A, alice)).toMatchObject({ id: row.id, method: 'github' });
    const spent = await db.freshSignIn.findUniqueOrThrow({ where: { id: row.id } });
    expect(spent.consumedFor).toBe('register');
    expect(await consume(BROWSER_A, alice)).toBeNull();
  });

  it('a leg started in browser A and finished in browser B confirms in neither (Ruth red pin 1)', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'google', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    // B finished the IdP proof, so B holds the leg id, but not A's cookie.
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_B, channel: 'idp' })).toBe(false);
    // A holds the cookie but never learns the leg id.
    expect(await confirmFreshSignIn(db, { legSecret: 'x'.repeat(43), browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(false);
    expect(await consume(BROWSER_A, alice)).toBeNull();
    expect(await consume(BROWSER_B, alice)).toBeNull();
    // A refused attempt does not burn the leg for its rightful browser.
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(true);
  });

  it('a secret confirms only on its own channel (Rook 6316353964: no IdP leg id in a form, no token in the leg cookie)', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    const { token } = await startEmailSignIn(db, { userId: bob, browserNonceHash: BROWSER_A, requestedFor: 'register' });
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'email' })).toBe(false);
    expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(false);
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(true);
    expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER_A, channel: 'email' })).toBe(true);
  });

  it('confirms once', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'apple', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(true);
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(false);
  });

  it('refuses a fresh sign-in for user A on user B\'s ceremony (Ruth red pin 3)', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' });
    expect(await consume(BROWSER_A, bob)).toBeNull();
    expect(await consume(BROWSER_A, alice)).not.toBeNull();
  });

  it('is not fresh 10 minutes after the identity proof', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await age(id, 10 * 60 + 1);
    expect(await consume(BROWSER_A, alice)).toBeNull();
  });

  it('is still fresh just inside 10 minutes', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await age(id, 10 * 60 - 30);
    expect(await consume(BROWSER_A, alice)).not.toBeNull();
  });

  it('cannot be confirmed after the leg expired', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      // #9173: back-dated, so no round trip can finish inside the leg (it once expired 1 ms after creation). created_at
      // moves too, because chk_fresh_sign_in_shape needs expires_at > created_at; signed_in_at stays created_at.
      await tx.$executeRaw`UPDATE fresh_sign_ins SET (created_at, signed_in_at, expires_at) =
        (SELECT t - interval '2 seconds', t - interval '2 seconds', t - interval '1 second' FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS t) n)
        WHERE id = ${id}`;
    });
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(false);
  });

  it('a deleted user can neither confirm nor consume', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    await db.user.update({ where: { id: alice }, data: { deletedAt: new Date() } });
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(false);
  });

  it('revoke accepts an IdP sign-in', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'google', browserNonceHash: BROWSER_A, requestedFor: 'revoke' });
    await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' });
    expect(await consume(BROWSER_A, alice, 'revoke', ['google'])).toMatchObject({ method: 'google' }); // #9067: the caller names the strong ones
  });
});

describe('email leg', () => {
  it('has no identity proof until the confirming POST, which sets signed_in_at', async () => {
    const { token } = await startEmailSignIn(db, { userId: alice, browserNonceHash: BROWSER_A, requestedFor: 'register' });
    const before = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    expect(before).toMatchObject({ method: 'email', signedInAt: null, confirmedAt: null, legHash: h(token) });
    expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER_B, channel: 'email' })).toBe(false);
    expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER_A, channel: 'email' })).toBe(true);
    const after = await db.freshSignIn.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.signedInAt).not.toBeNull();
    expect(after.confirmedAt?.getTime()).toBe(after.signedInAt?.getTime());
  });

  it('never counts for revoke (a magic link is never fresh enough to revoke)', async () => {
    // hadron-internal#302: each link is requested for the step it is spent for, so only the method decides here.
    const { token } = await startEmailSignIn(db, { userId: alice, browserNonceHash: BROWSER_A, requestedFor: 'revoke' });
    await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER_A, channel: 'email' });
    expect(await consume(BROWSER_A, alice, 'revoke')).toBeNull();
    const other = await startEmailSignIn(db, { userId: alice, browserNonceHash: BROWSER_A, requestedFor: 'end-window' });
    await confirmFreshSignIn(db, { legSecret: other.token, browserNonceHash: BROWSER_A, channel: 'email' });
    expect(await consume(BROWSER_A, alice, 'end-window')).toMatchObject({ method: 'email' });
  });
});

/**
 * #9165 (follow-up of #9164, cor:aut:030:01): `consumeFreshSignIn` is the SQL backstop of the passkey steps. The doors check
 * strength before it and under the anchor; this pins what the backstop does on its own, with the confirmation row itself
 * asserted (spent or not), not only the return value.
 */
describe('the strong set of consumeFreshSignIn (#9165)', () => {
  type Method = 'github' | 'google' | 'apple';
  /** A confirmed provider sign-in of `user` in browser A, requested for `step`; its row. */
  async function idpRow(user: string, method: Method, step: FreshSignInPurpose) {
    const { legId } = await recordIdpSignIn(db, { userId: user, method, browserNonceHash: BROWSER_A, requestedFor: step });
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' })).toBe(true);
    return db.freshSignIn.findFirstOrThrow({ where: { userId: user, method } });
  }
  async function emailRow(user: string, step: FreshSignInPurpose) {
    const { token } = await startEmailSignIn(db, { userId: user, browserNonceHash: BROWSER_A, requestedFor: step });
    expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER_A, channel: 'email' })).toBe(true);
    return db.freshSignIn.findFirstOrThrow({ where: { userId: user, method: 'email' } });
  }
  const spent = async (id: string) => (await db.freshSignIn.findUniqueOrThrow({ where: { id } })).consumedAt !== null;
  const consumedFor = async (id: string) => (await db.freshSignIn.findUniqueOrThrow({ where: { id } })).consumedFor;

  describe('revoke', () => {
    it.each([['no strong set given', undefined], ['an empty strong set', [] as const]])('with %s it refuses a confirmed provider sign-in and spends nothing', async (_n, strong) => {
      const row = await idpRow(alice, 'google', 'revoke');
      expect(await consume(BROWSER_A, alice, 'revoke', strong)).toBeNull();
      expect(await spent(row.id), 'the confirmation row is still unconsumed').toBe(false);
      expect(await consumedFor(row.id)).toBeNull();
      // The control: the same row is taken once the caller names it strong, so the refusal above is the missing set and nothing else.
      expect(await consume(BROWSER_A, alice, 'revoke', ['google'])).toMatchObject({ id: row.id, method: 'google' });
      expect(await spent(row.id)).toBe(true);
    });

    it('with a set it takes only a member: a provider outside it is refused and stays unspent', async () => {
      const github = await idpRow(alice, 'github', 'revoke');
      expect(await consume(BROWSER_A, alice, 'revoke', ['google'])).toBeNull();
      expect(await spent(github.id)).toBe(false);
      expect(await consume(BROWSER_A, alice, 'revoke', ['github'])).toMatchObject({ id: github.id });
    });
  });

  describe('end-window', () => {
    it.each([['no strong set given', undefined], ['an empty strong set', [] as const]])('with %s it refuses every provider and takes only an emailed link', async (_n, strong) => {
      const github = await idpRow(alice, 'github', 'end-window');
      const google = await idpRow(alice, 'google', 'end-window');
      expect(await consume(BROWSER_A, alice, 'end-window', strong)).toBeNull();
      expect(await spent(github.id)).toBe(false);
      expect(await spent(google.id)).toBe(false);
      const mail = await emailRow(alice, 'end-window');
      expect(await consume(BROWSER_A, alice, 'end-window', strong)).toMatchObject({ id: mail.id, method: 'email' });
      expect(await consumedFor(mail.id)).toBe('end-window');
      expect(await consume(BROWSER_A, alice, 'end-window', strong), 'no provider is left to take').toBeNull();
      expect(await spent(github.id)).toBe(false);
      expect(await spent(google.id)).toBe(false);
    });

    it('with a set it takes only its members and an emailed link, never another provider', async () => {
      const github = await idpRow(alice, 'github', 'end-window');
      const google = await idpRow(alice, 'google', 'end-window');
      const apple = await idpRow(alice, 'apple', 'end-window');
      const mail = await emailRow(alice, 'end-window');
      const taken = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const got = await consume(BROWSER_A, alice, 'end-window', ['google']);
        if (got) taken.add(got.id);
      }
      expect(taken).toEqual(new Set([google.id, mail.id]));
      expect(await spent(github.id), 'a provider outside the set is never taken').toBe(false);
      expect(await spent(apple.id), 'a provider outside the set is never taken').toBe(false);
    });
  });
});

describe('guard', () => {
  it('the migration and both schema-push paths carry the same guard', () => {
    const guard = readFileSync('prisma/fresh-sign-in-invariants.sql', 'utf8');
    // amalit-server#9061 widened consumed_for: its migration carries the file's shape check verbatim (not the trigger
    // function, whose later search_path pin a re-create would drop).
    const shape = /ALTER TABLE "fresh_sign_ins" DROP CONSTRAINT IF EXISTS "chk_fresh_sign_in_shape";[\s\S]*?\n\);\n/.exec(guard)![0];
    expect(readFileSync('prisma/migrations/20261227140000_provider_sign_in_records/migration.sql', 'utf8')).toContain(shape);
    expect(readFileSync('prisma/post-push.sql', 'utf8')).toContain('\\ir fresh-sign-in-invariants.sql');
    // #434: post-push.sql (above) is the test template's only path; the vitest global setup no longer re-applies it.
    expect(readFileSync('src/shared/test/globalSetup.ts', 'utf8')).not.toContain('fresh-sign-in-invariants.sql');
  });

  it('writes times from the database clock, whatever the statement said', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await db.$executeRaw`UPDATE fresh_sign_ins SET confirmed_at = '2001-01-01' WHERE id = ${id}`;
    const row = await db.freshSignIn.findUniqueOrThrow({ where: { id } });
    expect(row.confirmedAt!.getFullYear()).toBeGreaterThan(2001);
    void legId;
  });

  it.each([
    ['user_id', (id: string) => db.$executeRaw`UPDATE fresh_sign_ins SET user_id = ${bob} WHERE id = ${id}`],
    ['method', (id: string) => db.$executeRaw`UPDATE fresh_sign_ins SET method = 'google' WHERE id = ${id}`],
    ['browser_nonce_hash', (id: string) => db.$executeRaw`UPDATE fresh_sign_ins SET browser_nonce_hash = ${BROWSER_B} WHERE id = ${id}`],
    ['expires_at', (id: string) => db.$executeRaw`UPDATE fresh_sign_ins SET expires_at = expires_at + interval '1 hour' WHERE id = ${id}`],
  ])('keeps %s immutable', async (_c, mutate) => {
    await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await expect(mutate(id)).rejects.toThrow(/immutable/);
  });

  it('sets confirmed_at once', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await expect(db.$executeRaw`UPDATE fresh_sign_ins SET confirmed_at = NULL WHERE id = ${id}`).rejects.toThrow(/set once/);
  });

  it('refuses to spend an unconfirmed row, or an email row for revoke, even by hand', async () => {
    await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await expect(db.$executeRaw`UPDATE fresh_sign_ins SET consumed_at = now(), consumed_for = 'register' WHERE id = ${id}`).rejects.toThrow(/chk_fresh_sign_in_shape/);
    const { token } = await startEmailSignIn(db, { userId: bob, browserNonceHash: BROWSER_A, requestedFor: 'revoke' });
    await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER_A, channel: 'email' });
    const email = await db.freshSignIn.findFirstOrThrow({ where: { userId: bob } });
    await expect(db.$executeRaw`UPDATE fresh_sign_ins SET consumed_at = now(), consumed_for = 'revoke' WHERE id = ${email.id}`).rejects.toThrow(/chk_fresh_sign_in_shape/);
  });

  it('refuses a spent row with no purpose (Gene P2: NULL IN (...) is UNKNOWN, which a CHECK lets pass)', async () => {
    const { legId } = await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER_A, channel: 'idp' });
    const { id } = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await expect(db.$executeRaw`UPDATE fresh_sign_ins SET consumed_at = now() WHERE id = ${id}`).rejects.toThrow(/chk_fresh_sign_in_shape/);
    // The control: the same write with a purpose is accepted.
    await db.$executeRaw`UPDATE fresh_sign_ins SET consumed_at = now(), consumed_for = 'register' WHERE id = ${id}`;
  });

  it('refuses a row inserted already confirmed', async () => {
    await expect(db.$executeRaw`INSERT INTO fresh_sign_ins (id, user_id, method, browser_nonce_hash, leg_hash, expires_at, signed_in_at, confirmed_at)
      VALUES ('x1', ${alice}, 'github', ${BROWSER_A}, ${h('leg')}, now() + interval '1 hour', now(), now())`).rejects.toThrow(/unconfirmed/);
  });
});

describe('retention', () => {
  it('sweeps rows older than 24 hours and keeps newer ones', async () => {
    await recordIdpSignIn(db, { userId: alice, method: 'github', browserNonceHash: BROWSER_A, requestedFor: 'register' });
    await recordIdpSignIn(db, { userId: bob, method: 'github', browserNonceHash: BROWSER_B, requestedFor: 'register' });
    const old = await db.freshSignIn.findFirstOrThrow({ where: { userId: alice } });
    await age(old.id, 24 * 3600 + 1);
    await sweepFreshSignIns(db);
    expect(await db.freshSignIn.count({ where: { userId: alice } })).toBe(0);
    expect(await db.freshSignIn.count({ where: { userId: bob } })).toBe(1);
  });
});
