/**
 * amalit-server#9907, slice A: support asks to remove a lost provider sign-in. The doors through the resolver map with a real
 * portal sign-in context (as `/graphql` builds it); the record, its triggers and the notices on the real database. The
 * takes-effect job (slice B) is pinned in signInRemovalJob9907.test.ts.
 *
 * Mapped to the security design seat's findings (ama:node:hadronmemory.com:hadron-dev-team-shared:sprints:current:reviews:amalit-server-9907:ruth-design-slice-a):
 * F1 stop door refuses keys and Apps; F2 no notice, no request; F3 the person's view carries no reason and no administrator;
 * F4 the role is read under the transaction; F5 a terminal row belongs to its request; F6 an unknown id and a stranger get the
 * same answer. N3: the no-other-way-in refusal cannot fire in slice A (an address and a sender are required), so it has no test here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { decryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { signInRemovalMutations, signInRemovalQueries } from '../../api/graphql/schema/resolvers.signInRemovals.js';
import { processSignInRemovalNotices } from '../../jobs/sendUserDeletionNotices.js';
import { signInRemovalNoticeContent } from '../../auth/email.js';
import { authTypeDefs } from '../../api/graphql/schema/typeDefs.js';
import { portalPersonCtx } from '../../test/portalPerson.js';
import { SIGN_IN_REMOVAL_NOTICE_DAYS, MAX_REQUESTS_PER_ACCOUNT_WINDOW } from './signInRemoval.js';

const M = signInRemovalMutations as any;
const Q = signInRemovalQueries as any;
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

let admin: string;
let sue: string;
let tom: string;
const REASON = 'Sue lost her Apple ID and the phone; support verified her by video call.';

const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], googleId: `g-${handle}`, appleId: `a-${handle}`, ...over } })).id;
const adminCtx = () => portalPersonCtx(db, admin);
const request = async (over: Record<string, unknown> = {}) =>
  M.requestSignInRemoval({}, { userRef: sue, provider: 'APPLE', reason: REASON, ...over }, await adminCtx());
const allEvents = () => db.$queryRaw<any[]>`SELECT * FROM sign_in_removal_events`;
const eventsOf = (requestId: string) => db.$queryRaw<any[]>`SELECT * FROM sign_in_removal_events WHERE request_id = ${requestId} ORDER BY occurred_at, id`;

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
  admin = await mkUser('ada9907', { roles: ['ADMIN'] });
  sue = await mkUser('sue9907');
  tom = await mkUser('tom9907');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('requestSignInRemoval', () => {
  it('records the request with the seven days from the database clock and writes the notice in the same transaction', async () => {
    const out = await request();
    expect(out).toMatchObject({ userId: sue, provider: 'APPLE', reason: REASON, requestedBy: admin, state: 'OPEN' });
    const [row] = await eventsOf(out.id);
    expect(row).toMatchObject({ kind: 'requested', account_user_id: sue, provider: 'apple', actor_user_id: admin, actor_kind: 'administrator' });
    const [{ days }] = await db.$queryRaw<Array<{ days: number }>>`
      SELECT extract(epoch FROM (effective_at - occurred_at)) / 86400 AS days FROM sign_in_removal_events WHERE request_id = ${out.id}`;
    expect(Number(days)).toBeCloseTo(SIGN_IN_REMOVAL_NOTICE_DAYS, 6);
    const notice = await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: out.id } });
    expect(notice).toMatchObject({ status: 'PENDING', provider: 'apple' });
    expect(decryptToken(notice.recipientCiphertext!)).toBe('sue9907@example.test');
  });

  it('touches nothing on the account: the row is byte-identical after a request and after a stop', async () => {
    const before = await db.user.findUniqueOrThrow({ where: { id: sue } });
    const out = await request();
    expect(await db.user.findUniqueOrThrow({ where: { id: sue } })).toEqual(before);
    await M.stopSignInRemoval({}, { requestId: out.id }, await portalPersonCtx(db, sue));
    expect(await db.user.findUniqueOrThrow({ where: { id: sue } })).toEqual(before);
  });

  it('refuses a non-administrator the same way whatever the account is, before anything about it is read', async () => {
    const tomCtx = await portalPersonCtx(db, tom);
    expect(await codeOf(M.requestSignInRemoval({}, { userRef: sue, provider: 'APPLE', reason: REASON }, tomCtx))).toBe('FORBIDDEN');
    expect(await codeOf(M.requestSignInRemoval({}, { userRef: 'no-such-user-9907', provider: 'APPLE', reason: REASON }, tomCtx))).toBe('FORBIDDEN');
  });

  it('refuses an administrator whose role was removed after the token was signed (the role is read under the transaction)', async () => {
    const ctx = await adminCtx();
    await db.user.update({ where: { id: admin }, data: { roles: ['READER'] } });
    expect(await codeOf(M.requestSignInRemoval({}, { userRef: sue, provider: 'APPLE', reason: REASON }, ctx))).toBe('FORBIDDEN');
    expect(await allEvents()).toHaveLength(0);
    expect(await db.signInRemovalNotice.count()).toBe(0);
  });

  it('needs a fresh sign-in and refuses keys, Apps, sessions and impersonation', async () => {
    const a = await adminCtx();
    const args = { userRef: sue, provider: 'APPLE', reason: REASON };
    expect(await codeOf(M.requestSignInRemoval({}, args, await portalPersonCtx(db, admin, { ageMs: 11 * 60_000 })))).toBe('FRESH_SIGN_IN_REQUIRED');
    for (const over of [{ apiKeyId: 'k' }, { appId: 'a' }, { appKeyId: 'k' }, { sessionId: 's' }, { impersonation: { adminUserId: tom } },
      { workerCredential: {} }, { clientId: 'run:r9907' }]) {
      expect(await codeOf(M.requestSignInRemoval({}, args, { ...a, ...over }))).toBe('FRESH_SIGN_IN_REQUIRED');
    }
    expect(await allEvents()).toHaveLength(0);
    expect(await db.signInRemovalNotice.count()).toBe(0);
  });

  it('refuses the administrator\'s own account', async () => {
    await db.user.update({ where: { id: admin }, data: { appleId: 'a-admin' } });
    expect(await codeOf(request({ userRef: admin }))).toBe('SIGN_IN_REMOVAL_OWN_ACCOUNT');
  });

  it('refuses an account with no email address as not available yet (slice C opens it)', async () => {
    const noMail = await mkUser('nomail9907', { email: null });
    expect(await codeOf(request({ userRef: noMail }))).toBe('SIGN_IN_REMOVAL_NOT_AVAILABLE_YET');
    expect(await db.signInRemovalNotice.count()).toBe(0);
  });

  it('refuses when the server cannot send the notice: no notice, no request (F2)', async () => {
    vi.stubEnv('RESEND_API_KEY', '');
    expect(await codeOf(request())).toBe('SIGN_IN_REMOVAL_NOT_AVAILABLE_YET');
    expect(await allEvents()).toHaveLength(0);
  });

  it.each([
    ['a suspended account', { registrySuspendedAt: new Date() }, 'SIGN_IN_REMOVAL_ACCOUNT_SUSPENDED'],
    ['a deleted account', { deletedAt: new Date() }, 'USER_NOT_FOUND'],
  ])('refuses %s', async (_n, over, code) => {
    const u = await mkUser('state9907', over);
    expect(await codeOf(request({ userRef: u }))).toContain(code);
  });

  it('refuses a merged-away account', async () => {
    const src = await mkUser('merged9907');
    await db.userMerge.create({ data: { sourceUserId: src, targetUserId: tom, mergedBy: admin } });
    expect(await codeOf(request({ userRef: src }))).toBe('SIGN_IN_REMOVAL_ACCOUNT_MERGED');
  });

  it('refuses a sign-in the account does not have, an unknown provider and a bad reason', async () => {
    const onlyGoogle = await mkUser('goog9907', { appleId: null });
    expect(await codeOf(request({ userRef: onlyGoogle }))).toBe('SIGN_IN_REMOVAL_PROVIDER_NOT_CONNECTED');
    expect(await codeOf(request({ provider: 'FACEBOOK' }))).toBe('BAD_USER_INPUT');
    for (const reason of ['', '   ', 'x'.repeat(1001), 'a\u0000b']) expect(await codeOf(request({ reason }))).toBe('BAD_USER_INPUT');
    expect(await db.signInRemovalNotice.count()).toBe(0);
  });

  it('allows one open request per account and provider, and one per provider after a stop', async () => {
    const first = await request();
    expect(await codeOf(request())).toBe('SIGN_IN_REMOVAL_ALREADY_OPEN');
    await M.stopSignInRemoval({}, { requestId: first.id }, await portalPersonCtx(db, sue));
    expect(await codeOf(request())).toBe('NO_ERROR');
  });

  it('two requests at once for the same account and provider: exactly one is recorded', async () => {
    // Two administrators, so the per-administrator lock does not serialise them: only the account's lock does.
    const admin2 = await mkUser('bea9907', { roles: ['ADMIN'] });
    const ctx2 = await portalPersonCtx(db, admin2);
    const [a, b] = await Promise.all([codeOf(request()), codeOf(M.requestSignInRemoval({}, { userRef: sue, provider: 'APPLE', reason: REASON }, ctx2))]);
    expect([a, b].sort()).toEqual(['NO_ERROR', expect.stringMatching(/SIGN_IN_REMOVAL_(ALREADY_OPEN|RETRY)/)].sort());
    expect(await db.signInRemovalNotice.count()).toBe(1);
  });

  it('neither the request nor its notice is left when the notice cannot be written (both, or neither)', async () => {
    const spy = vi.spyOn(await import('../../../../shared/lib/tokenCrypto.js'), 'encryptToken').mockImplementationOnce(() => { throw new Error('encrypt failed'); });
    try {
      await expect(request()).rejects.toThrow(/encrypt failed/);
    } finally { spy.mockRestore(); }
    expect(await allEvents()).toHaveLength(0);
    expect(await db.signInRemovalNotice.count()).toBe(0);
  });

  it('limits the requests for one account in a day, a stop does not free a slot, so a request-stop loop cannot flood it', async () => {
    const own = await portalPersonCtx(db, sue);
    const providers = ['APPLE', 'GOOGLE'];
    let sent = 0;
    for (let i = 0; i < MAX_REQUESTS_PER_ACCOUNT_WINDOW; i++) {
      const out = await request({ provider: providers[i % 2] });
      await M.stopSignInRemoval({}, { requestId: out.id }, own);
      sent++;
    }
    expect(await codeOf(request())).toBe('SIGN_IN_REMOVAL_TOO_MANY_REQUESTS');
    expect(await db.signInRemovalNotice.count()).toBe(sent);
  });

  it('stops at twenty open requests per administrator', async () => {
    for (let i = 0; i < 20; i++) {
      const id = generateId();
      await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at)
        VALUES (${generateId()}, ${id}, 'requested', ${'other-' + i}, 'google', ${admin}, 'administrator', 'x', now() + interval '7 days')`;
    }
    expect(await codeOf(request())).toBe('SIGN_IN_REMOVAL_TOO_MANY_OPEN');
  });
});

describe('stopSignInRemoval', () => {
  it('lets the account\'s person stop: the answer and the listing carry no reason and no administrator (F3)', async () => {
    const out = await request();
    const own = await portalPersonCtx(db, sue);
    const listed = await Q.mySignInRemovals({}, {}, own);
    expect(listed).toHaveLength(1);
    expect(Object.keys(listed[0]).sort()).toEqual(['effectiveAt', 'id', 'provider', 'requestedAt', 'state']);
    const stopped = await M.stopSignInRemoval({}, { requestId: out.id }, own);
    expect(stopped).toMatchObject({ id: out.id, provider: 'APPLE', state: 'STOPPED' });
    expect(Object.keys(stopped).sort()).toEqual(['effectiveAt', 'id', 'provider', 'requestedAt', 'state']);
    expect(await Q.mySignInRemovals({}, {}, own)).toEqual([]);
    const [, ev] = await eventsOf(out.id);
    expect(ev).toMatchObject({ kind: 'stopped', actor_user_id: sue, actor_kind: 'account' });
  });

  it('lets an administrator stop, without a fresh sign-in, recorded as the administrator', async () => {
    const out = await request();
    const old = await portalPersonCtx(db, admin, { ageMs: 60 * 60_000 });
    expect(await codeOf(M.stopSignInRemoval({}, { requestId: out.id }, old))).toBe('NO_ERROR');
    const [, ev] = await eventsOf(out.id);
    expect(ev).toMatchObject({ kind: 'stopped', actor_user_id: admin, actor_kind: 'administrator' });
  });

  it('gives a stranger the same answer as an id that names nothing (F6)', async () => {
    const out = await request();
    const tomCtx = await portalPersonCtx(db, tom);
    expect(await codeOf(M.stopSignInRemoval({}, { requestId: out.id }, tomCtx))).toBe('SIGN_IN_REMOVAL_NOT_FOUND');
    expect(await codeOf(M.stopSignInRemoval({}, { requestId: 'nope' }, tomCtx))).toBe('SIGN_IN_REMOVAL_NOT_FOUND');
    expect(await eventsOf(out.id)).toHaveLength(1);
  });

  it('refuses a demoted administrator as a stranger', async () => {
    const out = await request();
    const ctx = await adminCtx();
    await db.user.update({ where: { id: admin }, data: { roles: ['READER'] } });
    expect(await codeOf(M.stopSignInRemoval({}, { requestId: out.id }, ctx))).toBe('SIGN_IN_REMOVAL_NOT_FOUND');
  });

  it.each([
    ['a user API key', { apiKeyId: 'k' }],
    ['an App', { appId: 'a' }],
    ['an App key', { appKeyId: 'k' }],
    ['a session', { sessionId: 's' }],
    ['an impersonation', { impersonation: { adminUserId: tom } }],
    ['a worker credential', { workerCredential: {} }],
    ['a run', { clientId: 'run:r9907' }],
  ])('refuses %s, for the account\'s person and for an administrator alike (F1)', async (_n, over) => {
    const out = await request();
    for (const who of [sue, admin]) {
      const ctx = { ...(await portalPersonCtx(db, who)), ...over };
      expect(await codeOf(M.stopSignInRemoval({}, { requestId: out.id }, ctx))).toBe('FORBIDDEN');
    }
    expect(await codeOf(Q.mySignInRemovals({}, {}, { ...(await portalPersonCtx(db, sue)), ...over }))).toBe('FORBIDDEN');
    expect(await eventsOf(out.id)).toHaveLength(1);
  });

  it('a second stop is not open; two stops at once have one winner', async () => {
    const out = await request();
    const ctx = await portalPersonCtx(db, sue);
    await M.stopSignInRemoval({}, { requestId: out.id }, ctx);
    expect(await codeOf(M.stopSignInRemoval({}, { requestId: out.id }, ctx))).toBe('SIGN_IN_REMOVAL_NOT_OPEN');
    const again = await request();
    const results = await Promise.all([codeOf(M.stopSignInRemoval({}, { requestId: again.id }, ctx)), codeOf(M.stopSignInRemoval({}, { requestId: again.id }, await adminCtx()))]);
    expect(results.filter((r) => r === 'NO_ERROR')).toHaveLength(1);
    expect((await eventsOf(again.id)).filter((e) => e.kind !== 'requested')).toHaveLength(1);
  });

  it('leaves the notice alone', async () => {
    const out = await request();
    await M.stopSignInRemoval({}, { requestId: out.id }, await portalPersonCtx(db, sue));
    expect((await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: out.id } })).status).toBe('PENDING');
  });
});

describe('the record', () => {
  it('refuses update, delete and a terminal row that does not belong to its request (F5)', async () => {
    const out = await request();
    await expect(db.$executeRaw`UPDATE sign_in_removal_events SET reason = 'changed' WHERE request_id = ${out.id}`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`DELETE FROM sign_in_removal_events WHERE request_id = ${out.id}`).rejects.toThrow(/append-only/);
    const term = (requestId: string, account: string, provider: string) => db.$executeRaw`
      INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind)
      VALUES (${generateId()}, ${requestId}, 'stopped', ${account}, ${provider}, ${sue}, 'account')`;
    await expect(term('no-such-request', sue, 'apple')).rejects.toThrow(/chk_sign_in_removal_event_request|needs the request/);
    await expect(term(out.id, tom, 'apple')).rejects.toThrow(/needs the request/);
    await expect(term(out.id, sue, 'google')).rejects.toThrow(/needs the request/);
    await term(out.id, sue, 'apple');
    await expect(term(out.id, sue, 'apple')).rejects.toThrow(/23505|already exists/);
  });

  it('refuses a second requested row under one request id, and a shape that does not fit its kind', async () => {
    const out = await request();
    const ins = (kind: string, extra: { reason?: string | null; eff?: boolean; drop?: string | null; actorKind?: string; actor?: string | null }) => db.$executeRaw`
      INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, drop_code)
      VALUES (${generateId()}, ${out.id}, ${kind}, ${sue}, 'apple', ${extra.actor === undefined ? admin : extra.actor}, ${extra.actorKind ?? 'administrator'},
        ${extra.reason ?? null}, ${extra.eff ? Prisma.sql`now() + interval '7 days'` : null}, ${extra.drop ?? null})`;
    await expect(ins('requested', { reason: 'again', eff: true })).rejects.toThrow(/23505|already exists/);
    await expect(ins('stopped', { reason: 'no reason on a stop' })).rejects.toThrow(/chk_sign_in_removal_event_shape/);
    await expect(ins('dropped', {})).rejects.toThrow(/chk_sign_in_removal_event_shape/);
    await expect(ins('dropped', { drop: 'MADE_UP', actorKind: 'system', actor: null })).rejects.toThrow(/chk_sign_in_removal_event_shape/);
    await expect(ins('applied', { actorKind: 'administrator' })).rejects.toThrow(/chk_sign_in_removal_event_shape/);
    // The drop codes of the job are in the closed set now, including the one for a notice that was not delivered (F2).
    await ins('dropped', { drop: 'NOTICE_NOT_DELIVERED', actorKind: 'system', actor: null });
  });
});

// Slice A's 'removes nothing' pin ended with slice B, which enables the takes-effect job: signInRemovalJob9907.test.ts.

describe('the notice', () => {
  it('is sent to the address at request time, names the provider and the day, and never the reason; the address is then cleared', async () => {
    const out = await request();
    const sent: Array<{ to: string; provider?: string; day?: Date }> = [];
    const n = await processSignInRemovalNotices(db as any, {
      configured: () => true,
      send: async (to, _act, notice) => { sent.push({ to, provider: notice?.provider, day: notice?.effectiveAt }); },
    });
    expect(n).toBe(1);
    expect(sent).toEqual([{ to: 'sue9907@example.test', provider: 'apple', day: expect.any(Date) }]);
    const row = await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: out.id } });
    expect(row).toMatchObject({ status: 'SENT', recipientCiphertext: null, claimToken: null, leaseUntil: null });
    expect(signInRemovalNoticeContent('apple', sent[0].day!, sent[0].to).subject).toContain(`on or after ${sent[0].day!.toISOString().slice(0, 10)}`);
    expect(signInRemovalNoticeContent('apple', sent[0].day!, sent[0].to).html).toContain('contact');
    const text = JSON.stringify(signInRemovalNoticeContent('apple', sent[0].day!, sent[0].to));
    expect(text).toContain('Apple');
    expect(text).toContain('sue9907@example.test');
    expect(text).toMatch(/contact .*support/);
    expect(text).toContain(sent[0].day!.toISOString().slice(0, 10));
    // #10153: the day is the earliest day, not a promise of that day.
    expect(text).toContain(`on or after ${sent[0].day!.toISOString().slice(0, 10)}`);
    expect(text).toContain('We remove it seven days after this email at the earliest.');
    expect(text).not.toMatch(/removed on \d/);
    expect(text).not.toContain('video call');
    expect(text).not.toMatch(/https?:/);
  });

  it('is still sent after the request was stopped', async () => {
    const out = await request();
    await M.stopSignInRemoval({}, { requestId: out.id }, await portalPersonCtx(db, sue));
    const sender = vi.fn(async () => {});
    expect(await processSignInRemovalNotices(db as any, { configured: () => true, send: sender })).toBe(1);
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('settles UNAVAILABLE and clears the address when the sender is gone', async () => {
    const out = await request();
    expect(await processSignInRemovalNotices(db as any, { configured: () => false, send: async () => {} })).toBe(1);
    expect(await db.signInRemovalNotice.findUniqueOrThrow({ where: { requestId: out.id } })).toMatchObject({ status: 'UNAVAILABLE', recipientCiphertext: null });
  });
});

describe('#10153 the words of the GraphQL surface', () => {
  const EARLIEST = 'The earliest date the sign-in is removed. It is later if the notice was sent late: never less than seven days after it was sent.';
  it('effectiveAt on both types says it is the earliest date', () => {
    for (const type of ['SignInRemoval', 'MySignInRemoval']) {
      const body = authTypeDefs.slice(authTypeDefs.indexOf(`type ${type} {`));
      expect(body.slice(0, body.indexOf('}'))).toContain(`"${EARLIEST}"\n    effectiveAt: DateTime!`);
    }
  });

  it('the mutation says a request is for the sign-in connected now', () => {
    const flat = authTypeDefs.replace(/\s+/g, ' ');
    expect(flat).toContain('The request is for the sign-in connected now: one of the same provider connected later is not removed, and the request is dropped.');
  });
});
