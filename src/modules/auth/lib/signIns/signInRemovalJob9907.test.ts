/**
 * amalit-server#9907, slice B: the takes-effect job. Xabat's gate (issue comment 8269739985) rulings (5)-(9) and the
 * acceptance (12), each pinned on the real database:
 * (5) at the effective time everything is judged again, and the request is dropped, with an event, when the sign-in is gone or
 *     no other way in would be left, by `anotherWayIn` (the predicate behind `mySignIns.canDisconnect`);
 * (6) only the named sign-in is removed: the email address and the other sign-ins are untouched;
 * (7) nothing changes before the effective time, and the sign-in still signs in the day before;
 * (8) idempotent, claimed with FOR UPDATE SKIP LOCKED, two runs at once remove once and record once, no impersonation;
 * (9) a suspended account, a merged one, a deleted one and a sign-in the person removed meanwhile are each dropped.
 * The security design seat's F2 (slice A design, revision 2): the job applies only once the notice was SENT; Peter's ruling on
 * BLIND F1 and F2 at 45790982 (PR comment 8297389225): seven days from the notice's send time too, and the requester judged again.
 *
 * Events are append-only, so a due request is written as its `requested` row with an effective time in the past, with its
 * notice, as slice A's own pin does: nothing here updates the record.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { signInRemovalMutations } from '../../api/graphql/schema/resolvers.signInRemovals.js';
import { resolveAppleUser } from '../../auth/apple.js';
import { authJobs } from '../../jobs/authJobs.js';
import { processSignInRemovalNotices } from '../../jobs/sendUserDeletionNotices.js';
import { encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { portalPersonCtx } from '../../test/portalPerson.js';
import { processDueSignInRemovals } from './signInRemoval.js';
import { recordSignIn } from './records.js';

const M = signInRemovalMutations as any;
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

let admin: string;
let sue: string;

const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], googleId: `g-${handle}`, appleId: `a-${handle}`, ...over } })).id;

type NoticeStatus = 'PENDING' | 'SENT' | 'FAILED' | 'UNAVAILABLE';
/**
 * A request whose effective time is `hoursFromNow` away (negative: past), with its notice in `notice`. Its `occurred_at` is
 * exactly seven days before, as the door writes it (and as #10087's CHECK requires of a hand-written row). A SENT notice was
 * sent `sentHoursAgo` hours ago, by default when the request was made (seven days before its effective time); `null` is a
 * SENT row with no send time (one sent before `sent_at` existed).
 */
async function requestDue(opts: {
  user?: string; provider?: 'apple' | 'google' | 'github'; hoursFromNow?: number; notice?: NoticeStatus; sentHoursAgo?: number | null;
  requester?: string;
} = {}) {
  const requestId = generateId();
  const user = opts.user ?? sue;
  const provider = opts.provider ?? 'apple';
  const hours = opts.hoursFromNow ?? -1;
  const status = opts.notice ?? 'SENT';
  const sentHoursAgo = opts.sentHoursAgo === undefined ? 7 * 24 - hours : opts.sentHoursAgo;
  await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
    VALUES (${generateId()}, ${requestId}, 'requested', ${user}, ${provider}, ${opts.requester ?? admin}, 'administrator', 'verified by video call',
      (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int),
      (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int) - interval '7 days')`;
  await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, sent_at, updated_at)
    VALUES (${requestId}, ${provider}, (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(hours => ${hours}::int),
      ${status}::"UserDeletionNoticeStatus",
      CASE WHEN ${status} = 'SENT' AND ${sentHoursAgo}::int IS NOT NULL
        THEN (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(hours => ${sentHoursAgo}::int) END,
      (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return requestId;
}
const eventsOf = (requestId: string) =>
  db.$queryRaw<any[]>`SELECT kind, actor_user_id, actor_kind, drop_code FROM sign_in_removal_events WHERE request_id = ${requestId} ORDER BY occurred_at, id`;
const terminalOf = async (requestId: string) => (await eventsOf(requestId)).filter((e) => e.kind !== 'requested');
const userRow = () => db.user.findUniqueOrThrow({ where: { id: sue } });
const signInRecords = () => db.providerSignInRecord.findMany({ where: { userId: sue }, orderBy: { provider: 'asc' } });

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
  admin = await mkUser('ada9907b', { roles: ['ADMIN'] });
  sue = await mkUser('sue9907b');
  await db.providerSignInRecord.createMany({ data: [{ userId: sue, provider: 'apple', addedVia: 'signup' }, { userId: sue, provider: 'google', addedVia: 'signup' }] as any });
  // Connected well before any request the rows below make (#10153: a sign-in connected after the request is not the one asked about).
  await db.$executeRaw`UPDATE provider_sign_in_records SET added_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 days'`;
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('#9907 (7) before the effective time', () => {
  it('changes nothing, and the sign-in still signs in the day before', async () => {
    const id = await requestDue({ hoursFromNow: 24 });
    const before = await userRow();
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect(await userRow()).toEqual(before);
    expect(await terminalOf(id)).toEqual([]);
    const signedIn = await resolveAppleUser({ sub: 'a-sue9907b', email: null, emailVerified: false, isPrivateEmail: false }, null);
    expect(signedIn.id).toBe(sue);
  });
});

describe('#9907 (6) at the effective time, with the notice sent', () => {
  it('removes only the named sign-in and records it once, by the system', async () => {
    const id = await requestDue();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect((await userRow()).appleId).toBeNull();
    expect((await signInRecords()).map((r) => r.provider)).toEqual(['google']);
    expect(await terminalOf(id)).toEqual([{ kind: 'applied', actor_user_id: null, actor_kind: 'system', drop_code: null }]);
    // The removed sign-in no longer reaches the account.
    const other = await resolveAppleUser({ sub: 'a-sue9907b', email: null, emailVerified: false, isPrivateEmail: false }, null);
    expect(other.id).not.toBe(sue);
  });

  // Riana's P3 and the LOCAL seat's survivor: the whole account row, for each provider, so a column added to any one branch
  // of `clearedProviderColumns` (the email address, say) is red.
  const cleared = { apple: { appleId: null }, google: { googleId: null }, github: { githubId: null, githubUsername: null } } as const;
  for (const provider of ['apple', 'google', 'github'] as const) {
    it(`removing ${provider} changes only ${provider}'s own columns: the email address and the other sign-ins are untouched`, async () => {
      await db.user.update({ where: { id: sue }, data: { githubId: 4242, githubUsername: 'sue-gh' } });
      await requestDue({ provider });
      const before = await userRow();
      expect(await processDueSignInRemovals(db as any)).toBe(1);
      const after = await userRow();
      expect(after).toEqual({ ...before, ...cleared[provider], updatedAt: after.updatedAt });
    });
  }
});

describe('#9907 (8) exactly once', () => {
  it('a second run finds nothing, and the request stays applied once', async () => {
    const id = await requestDue();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect(await terminalOf(id)).toHaveLength(1);
  });

  it('two runs at once (two replicas) over one request: one ends it, the other finds nothing', async () => {
    const id = await requestDue();
    const counts = await Promise.all([processDueSignInRemovals(db as any), processDueSignInRemovals(db as any)]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(await terminalOf(id)).toHaveLength(1);
    expect((await userRow()).appleId).toBeNull();
  });

  it('a stop after it took effect is refused, and the record keeps one terminal row', async () => {
    const id = await requestDue();
    await processDueSignInRemovals(db as any);
    expect(await codeOf(M.stopSignInRemoval({}, { requestId: id }, await portalPersonCtx(db, sue)))).toBe('SIGN_IN_REMOVAL_NOT_OPEN');
    expect(await terminalOf(id)).toHaveLength(1);
  });

  it('a stop in time leaves the sign-in, and the job records nothing more once the time has passed', async () => {
    // The stop is judged by state, not time: the request is already past its effective time when the job runs.
    const id = await requestDue();
    await M.stopSignInRemoval({}, { requestId: id }, await portalPersonCtx(db, sue));
    const stopped = await userRow();
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect(await userRow()).toEqual(stopped);
    expect((await terminalOf(id)).map((e) => e.kind)).toEqual(['stopped']);
  });
});

describe('#9907 (8) a request another replica holds', () => {
  it('is skipped, not waited for: the job ends the next one at once', async () => {
    const heldId = await requestDue({ hoursFromNow: -48 });
    const tom = await mkUser('tom9907c');
    const next = await requestDue({ user: tom, provider: 'google' });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let claimed!: () => void;
    const isClaimed = new Promise<void>((r) => { claimed = r; });
    // The other replica's claim on the earlier request, held open.
    const other = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sign_in_removal_events WHERE request_id = ${heldId} AND kind = 'requested' FOR UPDATE`;
      claimed();
      await held;
    }, { timeout: 20_000 });
    await isClaimed;
    const ran = await Promise.race([
      processDueSignInRemovals(db as any),
      new Promise<'waited'>((r) => setTimeout(() => r('waited'), 3_000)),
    ]);
    release();
    await other;
    expect(ran).toBe(1);
    expect((await terminalOf(next)).map((e) => e.kind)).toEqual(['applied']);
    expect(await terminalOf(heldId)).toEqual([]);
  });
});

describe('#9907 (8) a stop that commits while the job waits for the account', () => {
  it('is judged after the account lock: the job leaves it stopped, writes nothing and reports no failure', async () => {
    const id = await requestDue();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    // A stop in progress: it holds the account row (as stopSignInRemoval does) and commits its `stopped` row later.
    const stop = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${sue} FOR UPDATE`;
      locked();
      await held;
      await tx.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, occurred_at)
        VALUES (${generateId()}, ${id}, 'stopped', ${sue}, 'apple', ${sue}, 'account', (clock_timestamp() AT TIME ZONE 'UTC'))`;
    }, { timeout: 20_000 });
    await isLocked;
    const job = processDueSignInRemovals(db as any);
    // The job has claimed the request and waits for the account row.
    await new Promise((r) => setTimeout(r, 300));
    release();
    await stop;
    expect(await job).toBe(0);
    expect((await terminalOf(id)).map((e) => e.kind)).toEqual(['stopped']);
    expect((await userRow()).appleId).toBe('a-sue9907b');
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});

describe('#9907 (5)(9) dropped, with an event, never removed', () => {
  const dropped = async (id: string, code: string) => {
    expect(await terminalOf(id)).toEqual([{ kind: 'dropped', actor_user_id: null, actor_kind: 'system', drop_code: code }]);
  };

  it('SIGN_IN_GONE: the person removed the sign-in meanwhile', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { appleId: null } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id, 'SIGN_IN_GONE');
  });

  // #10153 (Victor's ruling, cor:aut:030:01): a request is for the sign-in connected when support made it, not for the provider.
  const reconnect = async (providerId: string) => {
    await db.user.update({ where: { id: sue }, data: { appleId: null } });
    await db.providerSignInRecord.deleteMany({ where: { userId: sue, provider: 'apple' } });
    await db.user.update({ where: { id: sue }, data: { appleId: providerId } });
    await db.$transaction((tx) => recordSignIn(tx, { userId: sue, provider: 'apple', via: 'provider_fresh_sign_in' }));
  };

  it('SIGN_IN_GONE: another account of the provider was connected after the request, and the new sign-in stays', async () => {
    const id = await requestDue();
    await reconnect('a-another-account');
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id, 'SIGN_IN_GONE');
    expect((await userRow()).appleId).toBe('a-another-account');
    expect((await signInRecords()).map((r) => r.provider)).toEqual(['apple', 'google']);
  });

  it('SIGN_IN_GONE: the same account connected again after the request is not lost either', async () => {
    const id = await requestDue();
    await reconnect('a-sue9907b');
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id, 'SIGN_IN_GONE');
    expect((await userRow()).appleId).toBe('a-sue9907b');
  });

  it('a sign-in with no record, or a record with no date, was there before records were kept: removed as today', async () => {
    const noRecord = await requestDue({ provider: 'apple' });
    await db.providerSignInRecord.deleteMany({ where: { userId: sue, provider: 'apple' } });
    const noDate = await requestDue({ provider: 'google' });
    await db.$executeRaw`UPDATE provider_sign_in_records SET added_at = NULL WHERE user_id = ${sue} AND provider = 'google'`;
    expect(await processDueSignInRemovals(db as any)).toBe(2);
    expect(await terminalOf(noRecord)).toEqual([{ kind: 'applied', actor_user_id: null, actor_kind: 'system', drop_code: null }]);
    expect(await terminalOf(noDate)).toEqual([{ kind: 'applied', actor_user_id: null, actor_kind: 'system', drop_code: null }]);
    expect(await userRow()).toMatchObject({ appleId: null, googleId: null });
  });

  it('only the account\'s own record counts: another person connecting the same provider later changes nothing here', async () => {
    const id = await requestDue();
    // The account has no record of its own for the provider: only another person's, made after the request, exists.
    await db.providerSignInRecord.deleteMany({ where: { userId: sue, provider: 'apple' } });
    const other = await mkUser('zed9907b', { googleId: null, appleId: 'a-zed9907b' });
    await db.$transaction((tx) => recordSignIn(tx, { userId: other, provider: 'apple', via: 'provider_fresh_sign_in' }));
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect(await terminalOf(id)).toEqual([{ kind: 'applied', actor_user_id: null, actor_kind: 'system', drop_code: null }]);
    expect((await userRow()).appleId).toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: other } })).appleId).toBe('a-zed9907b');
  });

  it('SIGN_IN_GONE: connected between the request and its effective time, the headline case (the comparison is with the request, not the effective time)', async () => {
    const id = await requestDue();
    await db.$executeRaw`UPDATE provider_sign_in_records p SET added_at = e.occurred_at + interval '3 days'
      FROM sign_in_removal_events e WHERE p.user_id = ${sue} AND p.provider = 'apple' AND e.request_id = ${id}`;
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect(await terminalOf(id)).toEqual([{ kind: 'dropped', actor_user_id: null, actor_kind: 'system', drop_code: 'SIGN_IN_GONE' }]);
    expect((await userRow()).appleId).toBe('a-sue9907b');
  });

  it('a connect is dated when it is written, not when its transaction began: one that waited on the account lock is after the request', async () => {
    await db.providerSignInRecord.deleteMany({ where: { userId: sue, provider: 'apple' } });
    const later = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_sleep(0.05)`;
      await recordSignIn(tx, { userId: sue, provider: 'apple', via: 'provider_fresh_sign_in' });
      const [row] = await tx.$queryRaw<Array<{ later: boolean }>>`
        SELECT added_at > (now() AT TIME ZONE 'UTC') + interval '40 milliseconds' AS later FROM provider_sign_in_records WHERE user_id = ${sue} AND provider = 'apple'`;
      return row.later;
    });
    expect(later).toBe(true); // added_at follows the transaction's start (now()) by the sleep, less the 40 ms margin: the ms rounding of timestamp(3) cannot close the gap; both values come from the database
    // The same on the second write of the same provider (the ON CONFLICT path).
    const again = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_sleep(0.05)`;
      await recordSignIn(tx, { userId: sue, provider: 'apple', via: 'provider_fresh_sign_in' });
      const [row] = await tx.$queryRaw<Array<{ later: boolean }>>`
        SELECT added_at > (now() AT TIME ZONE 'UTC') + interval '40 milliseconds' AS later FROM provider_sign_in_records WHERE user_id = ${sue} AND provider = 'apple'`;
      return row.later;
    });
    expect(again).toBe(true);
  });

  it('a sign-in connected in the very instant of the request is not later: removed as today (the strict comparison, on the stored values)', async () => {
    const id = await requestDue();
    await db.$executeRaw`UPDATE provider_sign_in_records p SET added_at = e.occurred_at
      FROM sign_in_removal_events e WHERE p.user_id = ${sue} AND p.provider = 'apple' AND e.request_id = ${id}`;
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect(await terminalOf(id)).toEqual([{ kind: 'applied', actor_user_id: null, actor_kind: 'system', drop_code: null }]);
  });

  it('a sign-in connected before the request and left alone is removed as today', async () => {
    const id = await requestDue();
    const [{ before }] = await db.$queryRaw<Array<{ before: boolean }>>`
      SELECT p.added_at < e.occurred_at AS before FROM provider_sign_in_records p, sign_in_removal_events e
      WHERE p.user_id = ${sue} AND p.provider = 'apple' AND e.request_id = ${id}`;
    expect(before).toBe(true);
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect(await terminalOf(id)).toEqual([{ kind: 'applied', actor_user_id: null, actor_kind: 'system', drop_code: null }]);
    expect((await userRow()).appleId).toBeNull();
  });

  it('NO_OTHER_WAY_IN: no other sign-in and no address would be left', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { googleId: null, email: null } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id, 'NO_OTHER_WAY_IN');
    expect((await userRow()).appleId).toBe('a-sue9907b');
  });

  it('NO_OTHER_WAY_IN: an address with no sender is not a way in', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { googleId: null } });
    vi.stubEnv('RESEND_API_KEY', '');
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id, 'NO_OTHER_WAY_IN');
  });

  it('ACCOUNT_SUSPENDED: suspended here, or by the registry', async () => {
    const here = await requestDue();
    await db.user.update({ where: { id: sue }, data: { localSuspendedAt: new Date() } });
    const tom = await mkUser('tom9907b', { registrySuspendedAt: new Date() });
    const registry = await requestDue({ user: tom });
    expect(await processDueSignInRemovals(db as any)).toBe(2);
    await dropped(here, 'ACCOUNT_SUSPENDED');
    await dropped(registry, 'ACCOUNT_SUSPENDED');
    expect((await userRow()).appleId).toBe('a-sue9907b');
  });

  it('ACCOUNT_MERGED: the account was merged into another', async () => {
    const id = await requestDue();
    const target = await mkUser('tgt9907b');
    await db.userMerge.create({ data: { sourceUserId: sue, targetUserId: target } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id, 'ACCOUNT_MERGED');
  });

  it('ACCOUNT_GONE: the account was deleted', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: sue }, data: { deletedAt: new Date() } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id, 'ACCOUNT_GONE');
  });

  it('NOTICE_NOT_DELIVERED: the notice failed or could not be sent', async () => {
    const failed = await requestDue({ notice: 'FAILED' });
    const unavailable = await requestDue({ provider: 'google', notice: 'UNAVAILABLE' });
    expect(await processDueSignInRemovals(db as any)).toBe(2);
    await dropped(failed, 'NOTICE_NOT_DELIVERED');
    await dropped(unavailable, 'NOTICE_NOT_DELIVERED');
    expect(await userRow()).toMatchObject({ appleId: 'a-sue9907b', googleId: 'g-sue9907b' });
  });
});

describe('#9907 a notice still being sent', () => {
  it('holds the request open past its time, removes nothing, and does not block a due one behind it', async () => {
    const pending = await requestDue({ hoursFromNow: -48, notice: 'PENDING' });
    const sent = await requestDue({ provider: 'google' });
    expect(await processDueSignInRemovals(db as any, { batchSize: 1 })).toBe(1);
    expect(await terminalOf(pending)).toEqual([]);
    expect((await terminalOf(sent)).map((e) => e.kind)).toEqual(['applied']);
    expect((await userRow()).appleId).toBe('a-sue9907b');
  });
});

describe('#9907 BLIND F1 (Peter\'s ruling): seven days from the notice actually sent, not only from the request', () => {
  it('a notice sent late: not applied at the effective time, still open, and applied once seven days have passed since it was sent', async () => {
    // The notice loop was off for the seven days and sent the notice a minute ago (rounded to an hour here).
    const late = await requestDue({ hoursFromNow: -1, sentHoursAgo: 0 });
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect(await terminalOf(late)).toEqual([]);
    expect((await userRow()).appleId).toBe('a-sue9907b');
    // Sent six days ago, due a day ago: still waits.
    const sixDays = await requestDue({ provider: 'google', hoursFromNow: -24, sentHoursAgo: 6 * 24 });
    expect(await processDueSignInRemovals(db as any)).toBe(0);
    expect(await terminalOf(sixDays)).toEqual([]);
  });

  it('applies at the send time plus the seven days, when that is after the effective time', async () => {
    const id = await requestDue({ hoursFromNow: -48, sentHoursAgo: 7 * 24 + 1 });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect((await terminalOf(id)).map((e) => e.kind)).toEqual(['applied']);
  });

  it('a SENT notice with no send time is not due: the request stays open, and does not hold back one behind it', async () => {
    const unknown = await requestDue({ hoursFromNow: -48, sentHoursAgo: null });
    const due = await requestDue({ provider: 'google' });
    expect(await processDueSignInRemovals(db as any, { batchSize: 1 })).toBe(1);
    expect(await terminalOf(unknown)).toEqual([]);
    expect((await terminalOf(due)).map((e) => e.kind)).toEqual(['applied']);
    expect((await userRow()).appleId).toBe('a-sue9907b');
  });

  it('the notice loop stamps the send time by the database clock at the move to SENT, and it never moves after', async () => {
    const id = await requestDue({ hoursFromNow: 24 * 7, notice: 'PENDING' });
    await db.signInRemovalNotice.update({ where: { requestId: id }, data: { recipientCiphertext: encryptToken('sue9907b@example.test') } });
    const sent: string[] = [];
    expect(await processSignInRemovalNotices(db as any, { configured: () => true, send: async (to) => { sent.push(to); } })).toBe(1);
    expect(sent).toEqual(['sue9907b@example.test']);
    const [{ sent_at: first, fresh }] = await db.$queryRaw<Array<{ sent_at: Date | null; fresh: boolean }>>`
      SELECT sent_at, sent_at > (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 minute' AS fresh
      FROM sign_in_removal_notices WHERE request_id = ${id}`;
    expect(first).not.toBeNull();
    expect(fresh).toBe(true);
    // A later touch of the row (a late ack writes SENT again) keeps the first send time; so does a hand-set one.
    await db.$executeRaw`UPDATE sign_in_removal_notices SET status = 'SENT', sent_at = now() - interval '30 days', attempts = attempts + 1 WHERE request_id = ${id}`;
    const [{ sent_at: again }] = await db.$queryRaw<Array<{ sent_at: Date }>>`SELECT sent_at FROM sign_in_removal_notices WHERE request_id = ${id}`;
    expect(again).toEqual(first);
  });

  it('a send time only on a SENT notice', async () => {
    const id = await requestDue({ hoursFromNow: 24, notice: 'PENDING' });
    await expect(db.$executeRaw`UPDATE sign_in_removal_notices SET sent_at = now() WHERE request_id = ${id}`).rejects.toThrow();
    const [{ sent_at }] = await db.$queryRaw<Array<{ sent_at: Date | null }>>`SELECT sent_at FROM sign_in_removal_notices WHERE request_id = ${id}`;
    expect(sent_at).toBeNull();
  });
});

describe('#9907 BLIND F2 (Peter\'s ruling, option a): the requester is judged again at the effective time', () => {
  const dropped = async (id: string) => {
    expect(await terminalOf(id)).toEqual([{ kind: 'dropped', actor_user_id: null, actor_kind: 'system', drop_code: 'REQUESTER_NOT_ADMIN' }]);
  };

  it('REQUESTER_NOT_ADMIN: the administrator lost the role meanwhile; the sign-in is kept', async () => {
    const id = await requestDue();
    await db.user.update({ where: { id: admin }, data: { roles: ['READER'] } });
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    await dropped(id);
    expect((await userRow()).appleId).toBe('a-sue9907b');
  });

  it('REQUESTER_NOT_ADMIN: the administrator was suspended or deleted meanwhile', async () => {
    const other = await mkUser('bob9907b', { roles: ['ADMIN'] });
    const suspended = await requestDue();
    const deleted = await requestDue({ provider: 'google', requester: other });
    await db.user.update({ where: { id: admin }, data: { localSuspendedAt: new Date() } });
    await db.user.update({ where: { id: other }, data: { deletedAt: new Date() } });
    expect(await processDueSignInRemovals(db as any)).toBe(2);
    await dropped(suspended);
    await dropped(deleted);
    expect(await userRow()).toMatchObject({ appleId: 'a-sue9907b', googleId: 'g-sue9907b' });
  });

  it('a requester still an administrator lets it take effect', async () => {
    await db.user.update({ where: { id: admin }, data: { roles: ['OWNER'] } });
    const id = await requestDue();
    expect(await processDueSignInRemovals(db as any)).toBe(1);
    expect((await terminalOf(id)).map((e) => e.kind)).toEqual(['applied']);
  });
});

describe('#9907 the job is started', () => {
  it('is in auth\'s jobs, off in tests and behind its own switch', () => {
    const job = authJobs.find((j) => j.name === 'signInRemovals');
    expect(job).toBeDefined();
    expect(job!.disabledReason()).toBe('NODE_ENV=test');
  });
});
