/**
 * amalit-server#9970, slice 1: pins for the follow-ups of #9907 slice A (#9914), tests only. Each test below was shown red
 * against a mutant of the code it pins (the mutants and their output are in the pull request), then the mutant was reverted.
 *
 * Pinned: the HTML escaping of the address in the notice; the stop door rethrows a non-FORBIDDEN error; the retry mapping of
 * `asRetryable` (P2034, P2028, a deadlock; anything else passes through); the two literals as numbers (7 days, 3 per window)
 * and the window by itself; `mySignInRemovals` own-account scope; the notice row key; `deleted_at IS NULL` on the account
 * lock; the per-administrator lock under a concurrent load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { signInRemovalMutations, signInRemovalQueries } from '../../api/graphql/schema/resolvers.signInRemovals.js';
import { signInRemovalNoticeContent } from '../../auth/email.js';
import { processSignInRemovalNotices } from '../../jobs/sendUserDeletionNotices.js';
import { portalPersonCtx } from '../../test/portalPerson.js';
import {
  MAX_OPEN_PER_ADMINISTRATOR, MAX_REQUESTS_PER_ACCOUNT_WINDOW, requestSignInRemoval, SIGN_IN_REMOVAL_NOTICE_DAYS, stopSignInRemoval,
} from './signInRemoval.js';

const M = signInRemovalMutations as any;
const Q = signInRemovalQueries as any;
const REASON = 'Lost the phone; verified by video call.';
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String((e as Error)?.message ?? e));

let admin: string;
let sue: string;
let tom: string;

const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], googleId: `g-${handle}`, appleId: `a-${handle}`, ...over } })).id;
const adminCtx = () => portalPersonCtx(db, admin);
const request = async (over: Record<string, unknown> = {}) =>
  M.requestSignInRemoval({}, { userRef: sue, provider: 'APPLE', reason: REASON, ...over }, await adminCtx());
const lib = (targetUserId: string, provider: 'apple' | 'google' = 'apple', actorUserId = admin) =>
  requestSignInRemoval(db as unknown as PrismaClient, { actorUserId, targetUserId, provider, reason: REASON });

/** A `requested` row written by hand: `hoursAgo` old by the database clock, open (no other row with its id). */
const seedRequested = (account: string, provider: string, actor: string, hoursAgo: number) => db.$executeRaw`
  INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
  VALUES (${generateId()}, ${generateId()}, 'requested', ${account}, ${provider}, ${actor}, 'administrator', 'x',
    (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(hours => ${hoursAgo}::int) + interval '7 days',
    (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(hours => ${hoursAgo}::int))`;

/**
 * A database client whose transactions run on the real one, but whose queries (and `$transaction` itself) fail as `fail` says.
 * `onSql` matches a query's text; `whole` makes `$transaction` itself reject.
 */
function failing(opts: { onSql?: RegExp; error?: unknown; whole?: unknown }): PrismaClient {
  if (opts.whole !== undefined) return { $transaction: async () => { throw opts.whole; } } as unknown as PrismaClient;
  return {
    $transaction: (fn: (tx: unknown) => Promise<unknown>, o?: unknown) => db.$transaction((tx) => fn(new Proxy(tx, {
      get: (t, p) => {
        if (p === '$queryRaw') {
          return (strings: TemplateStringsArray, ...v: unknown[]) => {
            if (opts.onSql!.test(strings.join('?'))) return Promise.reject(opts.error);
            return (t as any).$queryRaw(strings, ...v);
          };
        }
        const x = (t as any)[p];
        return typeof x === 'function' ? x.bind(t) : x;
      },
    })), o as any),
  } as unknown as PrismaClient;
}

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
  admin = await mkUser('ada9970', { roles: ['ADMIN'] });
  sue = await mkUser('sue9970');
  tom = await mkUser('tom9970');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('the notice text', () => {
  it('escapes the address: < > & " and \' come out as entities, and no tag of the address survives', () => {
    const { html } = signInRemovalNoticeContent('apple', new Date('2027-01-08T00:00:00Z'), `a<b>&"c'd@example.test`);
    expect(html).toContain('a&lt;b&gt;&amp;&quot;c&#39;d@example.test');
    expect(html).not.toContain('<b>');
    expect(html).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#39;)/);
  });
});

describe('the stop door and a database error', () => {
  it('rethrows an error of the administrator check that is not a refusal: it is not "request not found"', async () => {
    const out = await request();
    const boom = new Error('connection terminated');
    // tom is neither the account nor an administrator, so the door asks the administrator check, which fails in the database.
    // (#10152: the check reads the row without a lock, so the pin matches its read, not a FOR SHARE.)
    const refusal = await codeOf(stopSignInRemoval(failing({ onSql: /SELECT roles::text\[\] AS roles/, error: boom }), { requestId: out.id, callerUserId: tom }));
    expect(refusal).toBe('connection terminated');
    // The same caller with a healthy database is a stranger: NOT_FOUND.
    expect(await codeOf(stopSignInRemoval(db as unknown as PrismaClient, { requestId: out.id, callerUserId: tom }))).toBe('SIGN_IN_REMOVAL_NOT_FOUND');
  });
});

describe('the retry mapping (asRetryable)', () => {
  const retryable: Array<[string, unknown]> = [
    ['a Prisma write conflict (P2034)', Object.assign(new Error('write conflict'), { code: 'P2034' })],
    ['a Prisma transaction timeout (P2028)', Object.assign(new Error('transaction timed out'), { code: 'P2028' })],
    ['a deadlock', new Error('deadlock detected')],
    ['a serialization abort', new Error('could not serialize access')],
  ];
  it.each(retryable)('reads %s as a refusal to retry, at the request door and at the stop door', async (_n, error) => {
    const out = await request();
    expect(await codeOf(requestSignInRemoval(failing({ whole: error }), { actorUserId: admin, targetUserId: tom, provider: 'apple', reason: REASON }))).toBe('SIGN_IN_REMOVAL_RETRY');
    expect(await codeOf(stopSignInRemoval(failing({ whole: error }), { requestId: out.id, callerUserId: sue }))).toBe('SIGN_IN_REMOVAL_RETRY');
  });

  it('passes any other error through unchanged', async () => {
    const out = await request();
    const other = Object.assign(new Error('out of memory'), { code: 'P2002' });
    expect(await codeOf(requestSignInRemoval(failing({ whole: other }), { actorUserId: admin, targetUserId: tom, provider: 'apple', reason: REASON }))).toBe('out of memory');
    expect(await codeOf(stopSignInRemoval(failing({ whole: other }), { requestId: out.id, callerUserId: sue }))).toBe('out of memory');
  });
});

describe('the literals', () => {
  it('the notice period is seven days and the window allows three requests: as numbers, not as the constants', async () => {
    expect(SIGN_IN_REMOVAL_NOTICE_DAYS).toBe(7);
    expect(MAX_REQUESTS_PER_ACCOUNT_WINDOW).toBe(3);
    const out = await request();
    const [{ days }] = await db.$queryRaw<Array<{ days: number }>>`
      SELECT extract(epoch FROM (effective_at - occurred_at)) / 86400 AS days FROM sign_in_removal_events WHERE request_id = ${out.id}`;
    expect(Number(days)).toBeCloseTo(7, 6);
  });

  it('the window is its own check: three requests inside 24 hours refuse the fourth, and ones older than 24 hours do not count', { timeout: 20_000 }, async () => {
    // Three ended-looking rows would be open; they are on another provider, so only the window can refuse an apple request.
    for (let i = 0; i < 3; i++) await seedRequested(sue, 'google', tom, 1);
    expect(await codeOf(request())).toBe('SIGN_IN_REMOVAL_TOO_MANY_REQUESTS');
    await cleanRequests();
    for (let i = 0; i < 3; i++) await seedRequested(sue, 'google', tom, 25);
    expect(await codeOf(request())).toBe('NO_ERROR');
    await cleanRequests();
    for (let i = 0; i < 2; i++) await seedRequested(sue, 'google', tom, 1);
    expect(await codeOf(request())).toBe('NO_ERROR');
  });
});

/** The record is insert-only; a test that reseeds clears it the way `cleanDb` does, by truncating. */
async function cleanRequests() {
  await db.$executeRaw`TRUNCATE sign_in_removal_events, sign_in_removal_notices`;
}

describe('mySignInRemovals', () => {
  it('lists the caller\'s own requests only: a second person lists none of the first\'s', async () => {
    const forSue = await request();
    const forTom = await request({ userRef: tom });
    expect((await Q.mySignInRemovals({}, {}, await portalPersonCtx(db, sue))).map((r: { id: string }) => r.id)).toEqual([forSue.id]);
    expect((await Q.mySignInRemovals({}, {}, await portalPersonCtx(db, tom))).map((r: { id: string }) => r.id)).toEqual([forTom.id]);
    const bystander = await mkUser('bob9970');
    expect(await Q.mySignInRemovals({}, {}, await portalPersonCtx(db, bystander))).toEqual([]);
    // The administrator who asked is not the account: their own list is empty too.
    expect(await Q.mySignInRemovals({}, {}, await adminCtx())).toEqual([]);
  });
});

describe('the notice row key', () => {
  it('settles each notice by its own request id: the first send fails, the second succeeds, and only the second is SENT', async () => {
    const a = await request();
    const b = await request({ userRef: tom });
    const sent: string[] = [];
    const n = await processSignInRemovalNotices(db as any, {
      configured: () => true,
      send: async (to) => { if (to.startsWith('sue')) throw new Error('provider refused'); sent.push(to); },
    });
    expect(n).toBe(1);
    expect(sent).toEqual(['tom9970@example.test']);
    expect(await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: b.id } })).toMatchObject({ status: 'SENT', recipientCiphertext: null });
    // The failed one is untouched by the other's settling: still PENDING, its address kept, one try used.
    const first = await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: a.id } });
    expect(first).toMatchObject({ status: 'PENDING', attempts: 1 });
    expect(first.recipientCiphertext).not.toBeNull();
    // It is sent on the next pass.
    expect(await processSignInRemovalNotices(db as any, { configured: () => true, send: async (to) => { sent.push(to); } })).toBe(1);
    expect(sent).toEqual(['tom9970@example.test', 'sue9970@example.test']);
    expect((await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: a.id } })).status).toBe('SENT');
  });
});

describe('the locks of the request', () => {
  it('refuses a deleted account itself, whatever the door resolved: deleted_at IS NULL is on the account lock', async () => {
    const gone = await mkUser('gone9970', { deletedAt: new Date() });
    expect(await codeOf(lib(gone))).toBe('USER_NOT_FOUND');
    expect(await db.signInRemovalNotice.count()).toBe(0);
    // The same account, not deleted, is asked.
    const here = await mkUser('here9970');
    expect(await codeOf(lib(here))).toBe('NO_ERROR');
  });

  it('holds one administrator to twenty open requests when they are asked at once (the administrator\'s own lock)', { timeout: 60_000 }, async () => {
    expect(MAX_OPEN_PER_ADMINISTRATOR).toBe(20);
    const targets: string[] = [];
    for (let i = 0; i < 26; i++) targets.push(await mkUser(`t${i}x9970`));
    const results = await Promise.all(targets.map((t) => codeOf(lib(t))));
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM sign_in_removal_events WHERE kind = 'requested' AND actor_user_id = ${admin}`;
    expect(Number(n)).toBeLessThanOrEqual(20);
    expect(results.filter((r) => r === 'NO_ERROR').length).toBe(Number(n));
    expect(results.filter((r) => r === 'NO_ERROR').length).toBeGreaterThan(0);
    // Every answer is a success or one of the two refusals the lock and a retry produce; nothing else.
    expect(results.every((r) => ['NO_ERROR', 'SIGN_IN_REMOVAL_TOO_MANY_OPEN', 'SIGN_IN_REMOVAL_RETRY'].includes(r))).toBe(true);
  });
});
