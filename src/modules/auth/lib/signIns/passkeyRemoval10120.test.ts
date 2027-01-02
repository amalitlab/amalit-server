/**
 * amalit-server#10120 (cor:aut:040:08 Exceptions, S14 and S15; cor:aut:030:01 "How support helps"): support removes the lost
 * passkeys of someone who lost every one of them and has no strong sign-in. It reuses #9907's request, notice, stop, record and
 * takes-effect job: the request is `provider = 'passkey'`. Xabat's four catches, each red under its mutant (see the PR):
 *  (1) no strong sign-in AND at least one passkey, at the request and again at the end;
 *  (2) only a SUCCESSFUL passkey sign-in (or verified assertion) stops it, and a passkey registered in the window ends it;
 *  (3) the set removed is the set at the END, in one transaction under the user's anchor, through the existing revoke path;
 *  (4) exactly #9907's callers, and no administrator's account.
 * Plus the structural pin on S5: no other path lets an administrator revoke a passkey.
 *
 * The record is append-only, so a due request is written as its `requested` row with an effective time in the past, as
 * signInRemovalJob9907.test.ts does: nothing here updates the record.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { decryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { signInRemovalMutations } from '../../api/graphql/schema/resolvers.signInRemovals.js';
import { signInRemovalNoticeContent } from '../../auth/email.js';
import { createSignIn } from '../../auth/signIn.js';
import { processSignInRemovalNotices } from '../../jobs/sendUserDeletionNotices.js';
import { portalPersonCtx } from '../../test/portalPerson.js';
import { strongSignIns } from '../../test/strongSignIn.js';
import { processDueSignInRemovals } from './signInRemoval.js';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { decideCeremonyAssertion } from '../passkeys/ceremony.js';
import { restorePasskeyClockOffset, setPasskeyClockOffset } from '../../test/passkeyClockOffsetSeam.js';

const M = signInRemovalMutations as any;
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

let admin: string;
let sue: string;
const REASON = 'Sue lost every device that held a passkey; support verified her by video call.';

const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], ...over } })).id;

/**
 * A passkey, registered `hoursAgo` hours ago (default: long ago). The platform stamps a passkey's own times (a trigger refuses
 * any other), so an older one is written under the platform clock seam, put back before the transaction ends.
 */
async function seedPasskey(ownerId: string, opts: { hoursAgo?: number; revoked?: boolean; id?: string } = {}): Promise<string> {
  const id = opts.id ?? generateId();
  const hours = opts.hoursAgo ?? 24 * 30;
  await db.$transaction(async (tx) => {
    await setPasskeyClockOffset(tx as any, -hours * 3_600_000);
    await tx.$executeRaw`INSERT INTO passkey_credentials
      (id, owner_id, credential_id, public_key, algorithm, user_handle, enrollment_rp_id, label, registered_at, counter, transports, backup_eligible, backed_up)
      VALUES (${id}, ${ownerId}, ${Buffer.from(`cred-${id}`)}, ${Buffer.from('pk')}, -7, ${Buffer.alloc(32, 1)}, 'example.test', 'Synthetic',
        public.hadron_passkey_now(), 0, ARRAY['internal'], false, false)`;
    if (opts.revoked) await tx.$executeRaw`UPDATE passkey_credentials SET revoked_at = public.hadron_passkey_now() WHERE id = ${id}`;
    await restorePasskeyClockOffset(tx as any);
  });
  return id;
}
const passkeyRow = (id: string) => db.$queryRaw<any[]>`SELECT id, revoked_at, last_used_at FROM passkey_credentials WHERE id = ${id}`.then((r) => r[0]);

type NoticeStatus = 'PENDING' | 'SENT';
/** A passkey request whose effective time is `hoursFromNow` away (negative: past); its `occurred_at` exactly seven days before. */
async function requestDue(opts: { user?: string; hoursFromNow?: number; notice?: NoticeStatus; requester?: string } = {}) {
  const requestId = generateId();
  const user = opts.user ?? sue;
  const hours = opts.hoursFromNow ?? -1;
  const status = opts.notice ?? 'SENT';
  await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
    VALUES (${generateId()}, ${requestId}, 'requested', ${user}, 'passkey', ${opts.requester ?? admin}, 'administrator', 'verified by video call',
      (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int),
      (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int) - interval '7 days')`;
  await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, sent_at, updated_at)
    VALUES (${requestId}, 'passkey', (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int),
      ${status}::"UserDeletionNoticeStatus",
      CASE WHEN ${status} = 'SENT' THEN (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(hours => ${7 * 24 - hours}::int) END,
      (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return requestId;
}
/** A passkey request recorded at exactly `at` (a `timestamp` text) its seven days over: due now. */
async function requestAt(at: string) {
  const requestId = generateId();
  await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
    VALUES (${generateId()}, ${requestId}, 'requested', ${sue}, 'passkey', ${admin}, 'administrator', 'verified by video call',
      ${at}::timestamp + interval '7 days',
      ${at}::timestamp)`;
  await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, sent_at, updated_at)
    VALUES (${requestId}, 'passkey', ${at}::timestamp + interval '7 days', 'SENT'::"UserDeletionNoticeStatus",
      ${at}::timestamp + interval '1 day', (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return requestId;
}
/** A whole-millisecond time `days` ago, as text (what a passkey's own time columns hold). */
const msAgo = (days: number) => db.$queryRaw<Array<{ t: string }>>`
  SELECT (date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - make_interval(days => ${days}::int))::text AS t`.then((r) => r[0].t);
const eventsOf = (requestId: string) =>
  db.$queryRaw<any[]>`SELECT * FROM sign_in_removal_events WHERE request_id = ${requestId} ORDER BY occurred_at, id`;
const terminalOf = async (requestId: string) => (await eventsOf(requestId)).filter((e) => e.kind !== 'requested');
const adminCtx = () => portalPersonCtx(db, admin);
const requestPasskeys = async (over: Record<string, unknown> = {}) =>
  M.requestSignInRemoval({}, { userRef: sue, provider: 'PASSKEY', reason: REASON, ...over }, await adminCtx());
const signInBy = (passkeyId: string, userId = sue) =>
  db.$transaction((tx) => createSignIn(tx, { userId, method: 'email', passkeyId }));

/** One assertion through `decideCeremonyAssertion` (the step every passkey proof ends in): 'right' matches the ceremony's challenge. */
async function assertWith(passkeyId: string, challenge: 'right' | 'wrong'): Promise<boolean> {
  const [row] = await db.$queryRaw<any[]>`SELECT credential_id, public_key, counter, owner_id FROM passkey_credentials WHERE id = ${passkeyId}`;
  const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
  const bound = Buffer.from(`challenge-${generateId()}`);
  const ceremonyId = generateId();
  const nonce = sha(generateId());
  await db.$executeRaw`INSERT INTO passkey_ceremonies (id, purpose, browser_nonce_hash, challenge_hash, expires_at)
    VALUES (${ceremonyId}, 'SIGN_IN', ${nonce}, ${sha(bound)}, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '5 minutes')`;
  const used = challenge === 'right' ? bound : Buffer.from('some-other-challenge');
  const verified = {
    passkeyId, ownerId: row.owner_id, credentialId: Buffer.from(row.credential_id), publicKeyFingerprint: sha(Buffer.from(row.public_key)),
    priorCounter: Number(row.counter), newCounter: 0, challengeHash: sha(used),
  };
  return db.$transaction(async (tx) => (await decideCeremonyAssertion(tx, { ceremonyId, browserNonceHash: nonce, purpose: 'SIGN_IN', verified })) !== null);
}

let p1: string;
let p2: string;

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
  admin = await mkUser('ada10120', { roles: ['ADMIN'] });
  // Sue: an address, a Google sign-in that was added by an emailed link (not strong), two passkeys she lost.
  sue = await mkUser('sue10120', { googleId: 'g-sue10120' });
  await db.providerSignInRecord.create({ data: { userId: sue, provider: 'google', addedVia: 'emailed_link' } as any });
  p1 = await seedPasskey(sue);
  p2 = await seedPasskey(sue);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('the request (#10120 catch 1, the precondition, at the door)', () => {
  it('records a passkey request with seven days and a notice, and touches nothing on the account', async () => {
    const before = await db.user.findUniqueOrThrow({ where: { id: sue } });
    const out = await requestPasskeys();
    expect(out).toMatchObject({ userId: sue, provider: 'PASSKEY', requestedBy: admin, state: 'OPEN' });
    const [row] = await eventsOf(out.id);
    expect(row).toMatchObject({ kind: 'requested', account_user_id: sue, provider: 'passkey', actor_kind: 'administrator' });
    const notice = await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: out.id } });
    expect(notice).toMatchObject({ status: 'PENDING', provider: 'passkey' });
    expect(decryptToken(notice.recipientCiphertext!)).toBe('sue10120@example.test');
    expect(await db.user.findUniqueOrThrow({ where: { id: sue } })).toEqual(before);
    expect((await passkeyRow(p1)).revoked_at).toBeNull();
    expect((await passkeyRow(p2)).revoked_at).toBeNull();
  });

  it('refuses an account that has a strong sign-in, with the one answer an account with no passkey gets', async () => {
    await strongSignIns(db, sue, ['github']);
    const strongAnswer = await M.requestSignInRemoval({}, { userRef: sue, provider: 'PASSKEY', reason: REASON }, await adminCtx()).catch((e: any) => e);
    expect(strongAnswer.extensions.code).toBe('SIGN_IN_REMOVAL_USE_STRONG_SIGN_IN');
    const lone = await mkUser('lone10120');
    const noPasskeys = await M.requestSignInRemoval({}, { userRef: lone, provider: 'PASSKEY', reason: REASON }, await adminCtx()).catch((e: any) => e);
    expect(noPasskeys.extensions.code).toBe('SIGN_IN_REMOVAL_USE_STRONG_SIGN_IN');
    // Uniform: the same text, so the refusal never says which of the two it was.
    expect(noPasskeys.message).toBe(strongAnswer.message);
    expect(await db.$queryRaw<any[]>`SELECT 1 FROM sign_in_removal_events`).toEqual([]);
  });

  it('counts only an unrevoked passkey: an account whose passkeys are all revoked is refused the same way', async () => {
    const carl = await mkUser('carl10120');
    await seedPasskey(carl, { revoked: true });
    expect(await codeOf(requestPasskeys({ userRef: carl }))).toBe('SIGN_IN_REMOVAL_USE_STRONG_SIGN_IN');
  });

  it('does not count a sign-in that is not strong as a reason to refuse', async () => {
    expect(await codeOf(requestPasskeys())).toBe('NO_ERROR');
  });

  it('refuses a second open request for the same account', async () => {
    await requestPasskeys();
    expect(await codeOf(requestPasskeys())).toBe('SIGN_IN_REMOVAL_ALREADY_OPEN');
  });
});

describe('who may ask (#10120 catch 4: exactly #9907\'s callers)', () => {
  it('refuses a person who is not an administrator, before anything about the account is read', async () => {
    const tom = await mkUser('tom10120');
    const ctx = await portalPersonCtx(db, tom);
    expect(await codeOf(M.requestSignInRemoval({}, { userRef: sue, provider: 'PASSKEY', reason: REASON }, ctx))).toBe('FORBIDDEN');
    expect(await codeOf(M.requestSignInRemoval({}, { userRef: 'no-such-user-10120', provider: 'PASSKEY', reason: REASON }, ctx))).toBe('FORBIDDEN');
  });

  it('refuses an administrator without a fresh portal sign-in', async () => {
    const ctx = await portalPersonCtx(db, admin, { login: false });
    expect(await codeOf(M.requestSignInRemoval({}, { userRef: sue, provider: 'PASSKEY', reason: REASON }, ctx))).not.toBe('NO_ERROR');
  });

  it('refuses an administrator for their own account', async () => {
    await seedPasskey(admin);
    expect(await codeOf(requestPasskeys({ userRef: admin }))).toBe('SIGN_IN_REMOVAL_OWN_ACCOUNT');
  });

  it('refuses another administrator\'s account, an ADMIN and an OWNER alike', async () => {
    for (const role of ['ADMIN', 'OWNER'] as const) {
      const other = await mkUser(`other-${role}-10120`, { roles: [role] });
      await seedPasskey(other);
      expect(await codeOf(requestPasskeys({ userRef: other }))).toBe('SIGN_IN_REMOVAL_TARGET_IS_ADMIN');
    }
  });

  it('refuses a suspended account on a passkey request', async () => {
    await db.user.update({ where: { id: sue }, data: { registrySuspendedAt: new Date() } });
    expect(await codeOf(requestPasskeys())).toBe('SIGN_IN_REMOVAL_ACCOUNT_SUSPENDED');
  });
});

describe('the takes-effect job (#10120 catches 1 and 3): the passkeys at the END, all of them, once', () => {
  it('changes nothing before the effective time', async () => {
    const id = await requestDue({ hoursFromNow: 24 });
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect((await passkeyRow(p1)).revoked_at).toBeNull();
    expect(await terminalOf(id)).toEqual([]);
  });

  it('revokes every passkey at once, ends the sign-ins they created, keeps their records, and records which', async () => {
    const id = await requestDue();
    // A sign-in one of them completed BEFORE the request counts for nothing; it is ended with the passkey. Written with a
    // completed_at before the request (the row is immutable, but an insert may name it).
    const old = generateId();
    await db.$executeRaw`INSERT INTO sign_ins (id, user_id, method, completed_by_passkey_id, completed_at, expires_at)
      VALUES (${old}, ${sue}, 'email', ${p1}, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '30 days', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '30 days')`;
    const user = await db.user.findUniqueOrThrow({ where: { id: sue } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    for (const p of [p1, p2]) expect((await passkeyRow(p)).revoked_at).not.toBeNull();
    const row = await db.signIn.findUniqueOrThrow({ where: { id: old } });
    expect(row.endedAt).not.toBeNull();
    expect(await db.passkeyCredential.count({ where: { ownerId: sue } })).toBe(2);
    const [applied] = await terminalOf(id);
    expect(applied).toMatchObject({ kind: 'applied', actor_kind: 'system', provider: 'passkey' });
    expect([...applied.removed_passkey_ids].sort()).toEqual([p1, p2].sort());
    // Nothing else on the account.
    expect(await db.user.findUniqueOrThrow({ where: { id: sue } })).toEqual(user);
  });

  it('removes the set that exists at the end: a passkey already revoked meanwhile keeps its own time and is not listed', async () => {
    const id = await requestDue();
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE id = ${p1}`;
    const earlier = (await passkeyRow(p1)).revoked_at;
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect((await passkeyRow(p1)).revoked_at).toEqual(earlier);
    const [applied] = await terminalOf(id);
    expect(applied.removed_passkey_ids).toEqual([p2]);
  });

  it('two runs at once remove once and record once', async () => {
    const id = await requestDue();
    await Promise.all([processDueSignInRemovals(db as any), processDueSignInRemovals(db as any)]);
    expect((await terminalOf(id)).map((e) => e.kind)).toEqual(['applied']);
    expect((await eventsOf(id)).length).toBe(2);
  });

  it('records the set in id order, whatever order the rows are stored in (the highest id stored before the lowest)', async () => {
    const high = await seedPasskey(sue, { id: `ff${generateId().slice(2)}` });
    const low = await seedPasskey(sue, { id: `00${generateId().slice(2)}` });
    const sorted = [p1, p2, high, low].sort();
    expect(sorted[0]).toBe(low);
    expect(sorted[3]).toBe(high);
    const id = await requestDue();
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0].removed_passkey_ids).toEqual(sorted);
  });

  it('locks the set it lists: a passkey revoked by the owner meanwhile (its lock held first) is not listed', async () => {
    const id = await requestDue();
    const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT id FROM passkey_credentials WHERE id = $1 FOR UPDATE', [p2]);
      const job = processDueSignInRemovals(db as any);
      await new Promise((r) => setTimeout(r, 400));
      await other.query('UPDATE passkey_credentials SET revoked_at = public.hadron_passkey_now() WHERE id = $1', [p2]);
      await other.query('COMMIT');
      expect(await job).toBe(1);
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      await other.end();
    }
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'applied', removed_passkey_ids: [p1] });
  });

  it('is dropped, and nothing is removed, when the account has a strong sign-in at the end', async () => {
    const id = await requestDue();
    await strongSignIns(db, sue, ['github']);
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'STRONG_SIGN_IN_PRESENT', removed_passkey_ids: null });
    expect((await passkeyRow(p1)).revoked_at).toBeNull();
  });

  it('is dropped when the account was made an administrator (ADMIN or OWNER) after the request', async () => {
    for (const role of ['ADMIN', 'OWNER'] as const) {
      await db.user.update({ where: { id: sue }, data: { roles: ['READER'] } });
      const id = await requestDue();
      await db.user.update({ where: { id: sue }, data: { roles: [role] } });
      await processDueSignInRemovals(db as any);
      expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'TARGET_IS_ADMIN' });
      expect((await passkeyRow(p1)).revoked_at).toBeNull();
      await db.$executeRaw`TRUNCATE sign_in_removal_events, sign_in_removal_notices`;
    }
  });

  it('is dropped when no passkey is left to remove', async () => {
    const id = await requestDue();
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE owner_id = ${sue}`;
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'NO_PASSKEYS' });
  });

  it('is dropped when the administrator who asked is no longer one (as in #9907)', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: admin }, data: { roles: ['READER'] } });
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'REQUESTER_NOT_ADMIN' });
    expect((await passkeyRow(p1)).revoked_at).toBeNull();
  });

  it('removes nothing when the notice was not sent', async () => {
    const id = await requestDue({ notice: 'PENDING' });
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect(await terminalOf(id)).toEqual([]);
  });
});

describe('the owner objects (#10120, S15)', () => {
  it('a stop on day three leaves every passkey, and the job then does nothing', async () => {
    const out = await requestPasskeys();
    const stopped = await M.stopSignInRemoval({}, { requestId: out.id }, await portalPersonCtx(db, sue));
    expect(stopped).toMatchObject({ provider: 'PASSKEY', state: 'STOPPED' });
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect((await passkeyRow(p1)).revoked_at).toBeNull();
  });
});

describe('the passkeys show the person is not locked out (#10120 catch 2)', () => {
  it('a successful passkey sign-in during the window ends the request', async () => {
    const id = await requestDue();
    await signInBy(p2);
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'PASSKEY_USED' });
    expect((await passkeyRow(p1)).revoked_at).toBeNull();
    expect((await passkeyRow(p2)).revoked_at).toBeNull();
  });

  it('a verified assertion through the real deciding step ends it', async () => {
    const id = await requestDue();
    expect(await assertWith(p1, 'right')).toBe(true);
    expect((await passkeyRow(p1)).last_used_at).not.toBeNull();
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'PASSKEY_USED' });
  });

  it('a use at the very instant of the request ends it: a tie counts as after (all the times are whole milliseconds)', async () => {
    const at = await msAgo(8);
    await db.$executeRaw`UPDATE passkey_credentials SET last_used_at = ${at}::timestamp WHERE id = ${p1}`;
    const id = await requestAt(at);
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'PASSKEY_USED' });
  });

  it('a passkey registered at the very instant of the request ends it', async () => {
    const q = await seedPasskey(sue, { hoursAgo: 24 * 8 });
    const [{ t }] = await db.$queryRaw<Array<{ t: string }>>`SELECT registered_at::text AS t FROM passkey_credentials WHERE id = ${q}`;
    const id = await requestAt(t);
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'PASSKEY_REGISTERED' });
  });

  it('a use BEFORE the request does not stop it', async () => {
    const id = await requestDue();
    await db.$executeRaw`INSERT INTO sign_ins (id, user_id, method, completed_by_passkey_id, completed_at, expires_at)
      VALUES (${generateId()}, ${sue}, 'email', ${p1}, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - interval '8 days', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + interval '30 days')`;
    await db.$executeRaw`UPDATE passkey_credentials SET last_used_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) - interval '8 days' WHERE id = ${p1}`;
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'applied' });
  });

  it('a failed assertion through the real deciding step (wrong challenge) neither stops nor extends it', async () => {
    const id = await requestDue();
    expect(await assertWith(p1, 'wrong')).toBe(false);
    expect((await passkeyRow(p1)).last_used_at).toBeNull();
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'applied' });
  });

  it('a sign-in of ANOTHER account\'s passkey does not stop it', async () => {
    const id = await requestDue();
    const other = await mkUser('other10120');
    const theirs = await seedPasskey(other);
    await signInBy(theirs, other);
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'applied' });
  });

  it('a passkey REGISTERED after the request ends it, even one revoked again since', async () => {
    const id = await requestDue();
    await seedPasskey(sue, { hoursAgo: 0, revoked: true });
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'dropped', drop_code: 'PASSKEY_REGISTERED' });
    expect((await passkeyRow(p1)).revoked_at).toBeNull();
  });

  it('a passkey registered BEFORE the request does not', async () => {
    const id = await requestDue();
    await seedPasskey(sue, { hoursAgo: 24 * 8 });
    await processDueSignInRemovals(db as any);
    expect((await terminalOf(id))[0]).toMatchObject({ kind: 'applied' });
  });
});

describe('the notice says what happens, in the passkeys\' own words', () => {
  it('names the passkeys, how to stop it, and never the reason', () => {
    const { subject, html } = signInRemovalNoticeContent('passkey', new Date('2027-01-10T00:00:00Z'), 'sue10120@example.test');
    expect(subject).toMatch(/passkeys/i);
    expect(subject).toContain('2027-01-10');
    expect(html).toMatch(/passkeys/i);
    expect(html).toMatch(/use one of (them|your passkeys)/i);
    expect(html).not.toContain('A sign-in');
  });

  it('is sent by the existing notice job to the address at request time, naming the passkeys', async () => {
    const out = await requestPasskeys();
    const sent: Array<{ to: string; provider?: string }> = [];
    const n = await processSignInRemovalNotices(db as any, {
      configured: () => true,
      send: async (to, _act, notice) => { sent.push({ to, provider: notice?.provider }); },
    });
    expect(n).toBe(1);
    expect(sent).toEqual([{ to: 'sue10120@example.test', provider: 'passkey' }]);
    expect((await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: out.id } })).status).toBe('SENT');
  });
});

describe('the record (#10120: who, when, which passkeys)', () => {
  const insert = (id: string, o: { kind: string; provider?: string; actor?: 'system' | 'administrator' | 'account'; drop?: string; ids?: string }) => db.$executeRawUnsafe(
    `INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, drop_code, occurred_at, removed_passkey_ids)
     VALUES ('${generateId()}', '${id}', '${o.kind}', '${sue}', '${o.provider ?? 'passkey'}',
       ${o.actor === 'administrator' ? `'${admin}'` : o.actor === 'account' ? `'${sue}'` : 'NULL'}, '${o.actor ?? 'system'}',
       ${o.drop ? `'${o.drop}'` : 'NULL'}, (clock_timestamp() AT TIME ZONE 'UTC'), ${o.ids ?? 'NULL'})`);
  const shape = /chk_sign_in_removal_event_shape/;

  it('refuses a list on a stopped row (an otherwise valid stopped row is accepted without it)', async () => {
    const id = await requestDue();
    await expect(insert(id, { kind: 'stopped', actor: 'administrator', ids: "ARRAY['x']" })).rejects.toThrow(shape);
    await insert(id, { kind: 'stopped', actor: 'administrator' });
  });

  it('refuses a list on a dropped row', async () => {
    const id = await requestDue();
    await expect(insert(id, { kind: 'dropped', drop: 'NO_PASSKEYS', ids: "ARRAY['x']" })).rejects.toThrow(shape);
  });

  it('refuses a list on an applied row of a provider sign-in', async () => {
    const id = await requestDue();
    await expect(insert(id, { kind: 'applied', provider: 'passkey', ids: "ARRAY['x']" })).resolves.toBeDefined();
    const other = generateId();
    await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
      VALUES (${generateId()}, ${other}, 'requested', ${sue}, 'google', ${admin}, 'administrator', 'r',
        (clock_timestamp() AT TIME ZONE 'UTC') + interval '7 days', (clock_timestamp() AT TIME ZONE 'UTC'))`;
    await expect(insert(other, { kind: 'applied', provider: 'google', ids: "ARRAY['x']" })).rejects.toThrow(shape);
  });

  it('refuses an applied passkey row with no list, and with an empty one', async () => {
    const id = await requestDue();
    await expect(insert(id, { kind: 'applied' })).rejects.toThrow(shape);
    await expect(insert(id, { kind: 'applied', ids: "ARRAY[]::text[]" })).rejects.toThrow(shape);
  });
});

describe('S5 stays: no other path lets an administrator revoke a passkey (structural)', () => {
  const SRC = join(__dirname, '..', '..', '..', '..');
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? (n === 'generated' || n === 'node_modules' ? [] : walk(p)) : /\.ts$/.test(n) && !/\.test\.ts$/.test(n) ? [p] : [];
  });
  const files = walk(SRC);

  it('the definition is in passkeys/revoke.ts, used by revoke.ts itself and by signInRemoval.ts only', () => {
    const users = files.filter((f) => /\brevokeLockedPasskey\b/.test(readFileSync(f, 'utf8'))).map((f) => relative(SRC, f)).sort();
    expect(users).toEqual(['modules/auth/lib/passkeys/revoke.ts', 'modules/auth/lib/signIns/signInRemoval.ts']);
  });

  it('no GraphQL resolver or MCP tool file imports the passkey revoke module, or endSignInsCompletedBy', () => {
    const doors = files.filter((f) => /\/(api\/graphql|mcp)\//.test(f));
    const offenders = doors.filter((f) => /passkeys\/revoke\.js|endSignInsCompletedBy|revokeLockedPasskey/.test(readFileSync(f, 'utf8'))).map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('exactly the owner\'s revoke module and the first passkey\'s cancel link set revoked_at on a passkey', () => {
    const writers = files.filter((f) => /UPDATE\s+passkey_credentials[\s\S]{0,400}revoked_at\s*=/i.test(readFileSync(f, 'utf8')) || /passkeyCredential\.update(Many)?\([\s\S]{0,200}revokedAt/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f)).sort();
    expect(writers).toEqual(['modules/auth/lib/passkeys/cancel.ts', 'modules/auth/lib/passkeys/revoke.ts']);
  });
});
