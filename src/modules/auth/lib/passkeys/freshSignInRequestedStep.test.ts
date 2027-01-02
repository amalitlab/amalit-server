/**
 * cor:aut:030:01, cor:aut:040:09: a fresh sign-in is made for ONE step, and is spent only for the step it was requested for
 * (hadron-internal#302). The step is stored when the leg is recorded (`requested_for`); consume and the account peek pick only
 * a row of their own step, in the same statement as the pick, so a row of another step is never selected, spent or named.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import {
  confirmFreshSignIn, consumeFreshSignIn, peekFreshSignIn, peekFreshSignInUser, recordIdpSignIn, startEmailSignIn,
  type FreshSignInMethod, type FreshSignInPurpose,
} from './freshSignIn.js';
import { insertSoftPasskey, softPasskey } from '../../test/softPasskey.js';
import { createCeremony } from './ceremony.js';
import { endWindowEarly, previewWindowEnd } from './endWindow.js';
import { bindFirstRegistration } from './registration.js';
import { bindRevokeByIdp } from './revoke.js';

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const BROWSER = h('browser-step');
let alice: string;

beforeEach(async () => {
  await cleanDb(db);
  alice = (await db.user.create({ data: { handle: 'step-alice', roles: [] } })).id;
});

const PROVIDER_STEPS = ['apple', 'google', 'github'].flatMap((p) => [`connect:${p}`, `disconnect:${p}`]) as FreshSignInPurpose[];
const STEPS: FreshSignInPurpose[] = ['register', 'end-window', 'revoke', ...PROVIDER_STEPS];

/**
 * Spend for `purpose` with a `strong` list that admits `method`, so the method rules never decide the outcome here: only the step
 * does. (The method matrix is its own test, freshSignIn1631 and strongPasskeySteps9067, unchanged.)
 */
const consume = (purpose: FreshSignInPurpose, method: FreshSignInMethod) =>
  db.$transaction((tx) => consumeFreshSignIn(tx, { browserNonceHash: BROWSER, actingUserId: alice, purpose, strong: [method] }));

/** A confirmed provider row requested for `step`. */
async function providerRow(step: FreshSignInPurpose | null, method: Exclude<FreshSignInMethod, 'email'> = 'github') {
  const { legId } = await recordIdpSignIn(db, { userId: alice, method, browserNonceHash: BROWSER, requestedFor: step });
  expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: BROWSER, channel: 'idp' })).toBe(true);
  return db.freshSignIn.findFirstOrThrow({ where: { legHash: h(legId) } });
}

/** A confirmed email row requested for `step`. */
async function emailRow(step: FreshSignInPurpose | null) {
  const { token } = await startEmailSignIn(db, { userId: alice, browserNonceHash: BROWSER, requestedFor: step });
  expect(await confirmFreshSignIn(db, { legSecret: token, browserNonceHash: BROWSER, channel: 'email' })).toBe(true);
  return db.freshSignIn.findFirstOrThrow({ where: { legHash: h(token) } });
}

describe('each step\'s confirmation is refused at every other step and works at its own', () => {
  for (const requested of STEPS) {
    it(`a provider sign-in requested for ${requested}`, async () => {
      const row = await providerRow(requested);
      for (const other of STEPS.filter((s) => s !== requested)) {
        expect(await consume(other, 'github'), `${requested} spent as ${other}`).toBeNull();
      }
      expect(row.requestedFor).toBe(requested);
      // A refusal spends nothing: the row is still there for its own step.
      expect((await db.freshSignIn.findUniqueOrThrow({ where: { id: row.id } })).consumedAt).toBeNull();
      expect(await consume(requested, 'github')).toMatchObject({ id: row.id, method: 'github' });
      expect((await db.freshSignIn.findUniqueOrThrow({ where: { id: row.id } })).consumedFor).toBe(requested);
    });
  }

  // A magic link never counts for revoke (a method rule, unchanged), so the email leg has no revoke row to spend.
  for (const requested of STEPS.filter((s) => s !== 'revoke')) {
    it(`an email sign-in requested for ${requested}`, async () => {
      const row = await emailRow(requested);
      for (const other of STEPS.filter((s) => s !== requested)) {
        expect(await consume(other, 'email'), `${requested} spent as ${other}`).toBeNull();
      }
      expect((await db.freshSignIn.findUniqueOrThrow({ where: { id: row.id } })).consumedAt).toBeNull();
      expect(await consume(requested, 'email')).toMatchObject({ id: row.id, method: 'email' });
    });
  }
});

describe('the registration example', () => {
  it('a link confirmed for registration is refused for connecting, removing a sign-in and ending a waiting period, and still registers', async () => {
    const row = await emailRow('register');
    for (const other of ['connect:google', 'disconnect:github', 'end-window'] as const) expect(await consume(other, 'email')).toBeNull();
    expect(await consume('register', 'email')).toMatchObject({ id: row.id });
  });
});

describe('the provider is part of the step', () => {
  it('connect:google is never spent as connect:github, and connect as disconnect of the same provider', async () => {
    const row = await providerRow('connect:google', 'google');
    expect(await consume('connect:github', 'google')).toBeNull();
    expect(await consume('disconnect:google', 'google')).toBeNull();
    expect(await consume('connect:google', 'google')).toMatchObject({ id: row.id });
  });
});

describe('two rows for two steps at once', () => {
  it('each spends only its own, and a newer row of another step does not hide an older row of the right one', async () => {
    const older = await providerRow('register');
    const newer = await providerRow('end-window');
    // The newest qualifying row OF THE RIGHT STEP: `register` takes the older row although a newer one exists.
    expect(await consume('register', 'github')).toMatchObject({ id: older.id });
    expect(await consume('register', 'github')).toBeNull();
    expect(await consume('end-window', 'github')).toMatchObject({ id: newer.id });
  });
});

describe('a row with no step (requested before the step was stored, or a confirm-only start) spends for nothing', () => {
  it('a provider row', async () => {
    const row = await providerRow(null);
    expect(row.requestedFor).toBeNull();
    for (const step of STEPS) expect(await consume(step, 'github')).toBeNull();
  });
  it('an email row', async () => {
    await emailRow(null);
    for (const step of STEPS.filter((s) => s !== 'revoke')) expect(await consume(step, 'email')).toBeNull();
  });
});

describe('the peeks see only a row of their own step', () => {
  it('the account peek does not name the account for another step\'s row, and names it for its own', async () => {
    await providerRow('register');
    expect(await peekFreshSignInUser(db, { browserNonceHash: BROWSER, purpose: 'connect:google' })).toBeNull();
    expect(await peekFreshSignInUser(db, { browserNonceHash: BROWSER, purpose: 'disconnect:google' })).toBeNull();
    await providerRow('connect:google', 'google');
    expect(await peekFreshSignInUser(db, { browserNonceHash: BROWSER, purpose: 'connect:google' })).toEqual({ userId: alice, method: 'google' });
  });
  it('the page peek shows a confirmation only for its own step', async () => {
    await providerRow('end-window');
    expect(await peekFreshSignIn(db, { browserNonceHash: BROWSER, purpose: 'register' })).toBeNull();
    expect(await peekFreshSignIn(db, { browserNonceHash: BROWSER, purpose: 'end-window' })).toMatchObject({ method: 'github' });
  });
  it('a row with no step is seen by no peek', async () => {
    await providerRow(null);
    for (const step of STEPS) {
      expect(await peekFreshSignIn(db, { browserNonceHash: BROWSER, purpose: step })).toBeNull();
      expect(await peekFreshSignInUser(db, { browserNonceHash: BROWSER, purpose: step })).toBeNull();
    }
  });
});

describe('the steps that name the user before they spend read only a row of their own step', () => {
  const ceremony = async (purpose: 'REGISTER' | 'REVOKE', cookie: string) =>
    (await db.$transaction((tx) => createCeremony(tx, { purpose, browserNonceHash: h(cookie), ttlSeconds: 300, challengeIsId: true }))).id;

  it('ending a waiting period, and its preview, see nothing in another step\'s row, and take their own beside it', async () => {
    await insertSoftPasskey(db, alice, softPasskey(), { firstWindow: true }); // registered with github
    const other = await emailRow('register');
    expect(await previewWindowEnd(db, { signInBrowserHash: BROWSER })).toBeNull();
    expect(await endWindowEarly(db, { signInBrowserHash: BROWSER })).toBeNull();
    const own = await emailRow('end-window');
    expect(await previewWindowEnd(db, { signInBrowserHash: BROWSER })).toMatchObject({ method: 'github' });
    expect(await endWindowEarly(db, { signInBrowserHash: BROWSER })).toMatchObject({ passkeyId: expect.any(String) });
    expect((await db.freshSignIn.findUniqueOrThrow({ where: { id: own.id } })).consumedFor).toBe('end-window');
    expect((await db.freshSignIn.findUniqueOrThrow({ where: { id: other.id } })).consumedAt).toBeNull();
  });

  it('a first registration binds no one from another step\'s row, and binds from its own beside it', async () => {
    const cer = await ceremony('REGISTER', 'c-reg');
    const bind = () => bindFirstRegistration(db, { ceremonyId: cer, ceremonyNonceHash: h('c-reg'), signInBrowserHash: BROWSER, rpId: 'example.test' });
    await providerRow('end-window');
    expect(await bind()).toBeNull();
    await providerRow('register');
    expect(await bind()).toMatchObject({ userId: alice });
  });

  it('removing a passkey binds no one from another step\'s row, and answers nothing about its strength', async () => {
    await insertSoftPasskey(db, alice, softPasskey(), {});
    const cer = await ceremony('REVOKE', 'c-rev');
    await providerRow('register');
    expect(await bindRevokeByIdp(db, { ceremonyId: cer, ceremonyNonceHash: h('c-rev'), signInBrowserHash: BROWSER })).toBeNull();
  });
});

describe('the database holds the step', () => {
  it('refuses a step outside the value set', async () => {
    await expect(db.$executeRaw`INSERT INTO fresh_sign_ins (id, user_id, method, browser_nonce_hash, leg_hash, expires_at, signed_in_at, requested_for)
      VALUES ('fsi-bad-step', ${alice}, 'github', ${BROWSER}, ${h('leg-bad')}, now() + interval '5 minutes', now(), 'connect:*')`).rejects.toThrow(/chk_fresh_sign_in_requested_for/);
  });
  it('never changes the step once written', async () => {
    const row = await providerRow('register');
    await expect(db.$executeRaw`UPDATE fresh_sign_ins SET requested_for = 'revoke' WHERE id = ${row.id}`).rejects.toThrow(/identity is immutable/);
    const none = await providerRow(null);
    await expect(db.$executeRaw`UPDATE fresh_sign_ins SET requested_for = 'register' WHERE id = ${none.id}`).rejects.toThrow(/identity is immutable/);
  });
  it('refuses spending a row for a step other than its own, even by a direct update', async () => {
    const row = await providerRow('register');
    await expect(db.$executeRaw`UPDATE fresh_sign_ins SET consumed_at = now(), consumed_for = 'revoke' WHERE id = ${row.id}`).rejects.toThrow(/chk_fresh_sign_in_requested_for/);
    expect((await db.freshSignIn.findUniqueOrThrow({ where: { id: row.id } })).consumedAt).toBeNull();
  });
});

/**
 * The test databases take these objects from the invariants file (post-push), production from the migration; this pin keeps
 * the two the same. It names the migration that last carried them: a change to these sections of the invariants file ships
 * in a new migration, and this pin moves to that migration (as cancel1631 and deleteUserPasskeys1631 pin theirs).
 */
describe('one source for the step\'s checks and guard', () => {
  it('the migration carries the invariants file\'s step checks and guard function verbatim', () => {
    const file = readFileSync(new URL('../../../../../prisma/fresh-sign-in-invariants.sql', import.meta.url), 'utf8');
    const migration = readFileSync(
      new URL('../../../../../prisma/migrations/20270102130000_fresh_sign_in_requested_for/migration.sql', import.meta.url), 'utf8');
    const parts = [
      /ALTER TABLE "pending_login_states" DROP CONSTRAINT IF EXISTS "chk_pending_login_ceremony_step";[\s\S]*?\n\);\n/,
      /ALTER TABLE "fresh_sign_ins" DROP CONSTRAINT IF EXISTS "chk_fresh_sign_in_requested_for";[\s\S]*?\n\);\n/,
      /CREATE OR REPLACE FUNCTION hadron_guard_fresh_sign_in\(\)[\s\S]*?END \$\$;\n/,
    ];
    for (const re of parts) expect(migration).toContain(re.exec(file)![0]);
  });
});
