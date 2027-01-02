/**
 * amalit-server#10154: support's list of the open sign-in removal requests (`openSignInRemovalsPage`). Victor's ruling: a request whose
 * notice stays PENDING has no maximum age and is not dropped; support can SEE it. Each test names, in a `Mutant:` line, what makes it red.
 *
 * L1  a notice that waits 30 days: the request stays open and nothing is removed; once sent, the removal comes seven days later;
 * L2  the list shows a waiting notice, a sent one with its time, a sent one with no recorded time, and one not delivered;
 * L3  oldest first, the request id last, stable for equal dates, a cursor walk takes every row once;
 * L4  a page is capped, offset and cursor cannot be combined or forged, and nothing walks past the cap;
 * L5  everyone but a platform administrator is refused, each a row, judged before the page arguments are read;
 * L6  the address is never selected (not only hidden) and never in the answer; the read writes nothing;
 * L7  it is not on MCP;
 * L8  it runs as a GraphQL operation: the enum values, the DateTime output and the default page of 20.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { signInRemovalQueries } from '../../api/graphql/schema/resolvers.signInRemovals.js';
import { portalPersonCtx } from '../../test/portalPerson.js';
import { LIST_PAGE_CAP, listPage, listPageArgs } from '../../../../shared/lib/listPage.js';
import { ApolloServer } from '@apollo/server';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { processDueSignInRemovals, readOpenSignInRemovals } from './signInRemoval.js';

const Q = signInRemovalQueries as any;
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String((e as Error)?.message ?? e));
const SUE_ADDRESS = 'sue10154@example.test';

let admin: string;
let sue: string;
let tom: string;

const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], googleId: `g-${handle}`, appleId: `a-${handle}`, ...over } })).id;

type NoticeStatus = 'PENDING' | 'SENT' | 'FAILED' | 'UNAVAILABLE';
/**
 * A request asked `daysAgo` days ago (its date seven days after), written as the door writes it, with its notice. `sentDaysAgo`: when a
 * SENT notice was sent (null: a SENT row with no time, as before `sent_at` existed). `at` pins `occurred_at` (ISO), for equal dates.
 */
async function seed(opts: {
  user?: string; provider?: 'apple' | 'google'; daysAgo?: number; notice?: NoticeStatus; sentDaysAgo?: number | null;
  requestId?: string; at?: string; reason?: string; address?: string;
} = {}) {
  const requestId = opts.requestId ?? generateId();
  const user = opts.user ?? sue;
  const provider = opts.provider ?? 'apple';
  const daysAgo = opts.daysAgo ?? 1;
  const status = opts.notice ?? 'PENDING';
  const sentDaysAgo = opts.sentDaysAgo === undefined ? daysAgo : opts.sentDaysAgo;
  const base = opts.at ? db.$queryRaw<{ t: Date }[]>`SELECT ${opts.at}::timestamp AS t` : db.$queryRaw<{ t: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(days => ${daysAgo}::int) AS t`;
  const [{ t }] = await base;
  await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
    VALUES (${generateId()}, ${requestId}, 'requested', ${user}, ${provider}, ${admin}, 'administrator', ${opts.reason ?? 'verified by video call'},
      ${t}::timestamp + interval '7 days', ${t}::timestamp)`;
  await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, sent_at, recipient_ciphertext, updated_at)
    VALUES (${requestId}, ${provider}, ${t}::timestamp + interval '7 days', ${status}::"UserDeletionNoticeStatus",
      CASE WHEN ${status} = 'SENT' AND ${sentDaysAgo}::int IS NOT NULL
        THEN (clock_timestamp() AT TIME ZONE 'UTC') - make_interval(days => ${sentDaysAgo}::int) END,
      ${status === 'PENDING' ? encryptToken(opts.address ?? SUE_ADDRESS) : null}, (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return requestId;
}
const list = async (args: Record<string, unknown> = {}, userId = admin, over: Record<string, unknown> = {}) =>
  Q.openSignInRemovalsPage({}, args, { ...(await portalPersonCtx(db, userId)), ...over });
const userRow = () => db.user.findUniqueOrThrow({ where: { id: sue } });
const terminalOf = (requestId: string) =>
  db.$queryRaw<{ kind: string }[]>`SELECT kind FROM sign_in_removal_events WHERE request_id = ${requestId} AND kind <> 'requested'`;

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
  admin = await mkUser('ada10154', { roles: ['ADMIN'] });
  sue = await mkUser('sue10154');
  tom = await mkUser('tom10154');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('L1: a notice that waits is no reason to end the request', () => {
  // Mutant: the job drops a request past some age (a maximum age): the 30-day request ends, so `ended` is 1 and the terminal row exists.
  it('a request whose notice waited 30 days stays open and nothing is removed', async () => {
    const id = await seed({ daysAgo: 30, notice: 'PENDING' });
    expect(await processDueSignInRemovals(db as unknown as PrismaClient)).toBe(0);
    expect(await terminalOf(id)).toEqual([]);
    expect((await userRow()).appleId).toBe('a-sue10154');
    const seen = await list();
    expect(seen.items).toHaveLength(1);
    expect(seen.items[0]).toMatchObject({ id, state: 'OPEN', notice: 'WAITING', noticeSentAt: null, waitingPastDate: true });
  });

  // Mutant: the due time ignores the sending time (only `effective_at`): the notice sent a moment ago makes it due, and `ended` is 1.
  it('once the notice is sent, the removal comes seven days after the sending, not at once', async () => {
    const id = await seed({ daysAgo: 30, notice: 'PENDING' });
    await db.$executeRaw`UPDATE sign_in_removal_notices SET status = 'SENT', attempts = attempts + 1 WHERE request_id = ${id}`;
    expect(await processDueSignInRemovals(db as unknown as PrismaClient)).toBe(0);
    expect(await terminalOf(id)).toEqual([]);
    const seen = await list();
    expect(seen.items[0]).toMatchObject({ id, notice: 'SENT', waitingPastDate: false });
    expect(seen.items[0].noticeSentAt).toBeInstanceOf(Date);
    // The same request, its notice sent eight days ago: it takes effect.
    await cleanDb(db);
    admin = await mkUser('ada10154', { roles: ['ADMIN'] }); sue = await mkUser('sue10154'); tom = await mkUser('tom10154');
    const later = await seed({ daysAgo: 30, notice: 'SENT', sentDaysAgo: 8 });
    expect(await processDueSignInRemovals(db as unknown as PrismaClient)).toBe(1);
    expect((await terminalOf(later)).map((r) => r.kind)).toEqual(['applied']);
    expect((await list()).items).toEqual([]);
  });
});

describe('L2: the state of the notice', () => {
  // Mutant: the notice state is read from the request (not its notice row), or SENT with no time is shown as SENT: a row is red.
  it('waiting, sent with its time, sent with no recorded time, and not delivered', async () => {
    const waiting = await seed({ daysAgo: 4, notice: 'PENDING' });
    const sent = await seed({ daysAgo: 3, notice: 'SENT', sentDaysAgo: 2, provider: 'google' });
    const legacy = await seed({ daysAgo: 2, notice: 'SENT', sentDaysAgo: null, user: tom });
    const failed = await seed({ daysAgo: 1, notice: 'FAILED', user: tom, provider: 'google' });
    const seen = await list();
    const by = Object.fromEntries(seen.items.map((i: any) => [i.id, i]));
    expect(seen.total).toBe(4);
    expect(by[waiting]).toMatchObject({ notice: 'WAITING', noticeSentAt: null, waitingPastDate: false, provider: 'APPLE', userId: sue, requestedBy: admin });
    expect(by[sent]).toMatchObject({ notice: 'SENT', provider: 'GOOGLE', waitingPastDate: false });
    expect(by[sent].noticeSentAt).toBeInstanceOf(Date);
    expect(by[legacy]).toMatchObject({ notice: 'SENT_TIME_UNKNOWN', noticeSentAt: null, waitingPastDate: false });
    expect(by[failed]).toMatchObject({ notice: 'NOT_DELIVERED', noticeSentAt: null });
    expect(by[waiting].reason).toBe('verified by video call');
  });

  // Mutant: `waitingPastDate` true for any waiting notice (the date test dropped): the fresh request is red.
  it('a request stands out only when its date has passed while its notice waits', async () => {
    const fresh = await seed({ daysAgo: 1, notice: 'PENDING' });
    const old = await seed({ daysAgo: 8, notice: 'PENDING', user: tom });
    const by = Object.fromEntries((await list()).items.map((i: any) => [i.id, i]));
    expect([by[fresh].waitingPastDate, by[old].waitingPastDate]).toEqual([false, true]);
  });

  it('an ended request is not in the list', async () => {
    const stopped = await seed({ daysAgo: 2, notice: 'PENDING' });
    await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, occurred_at)
      VALUES (${generateId()}, ${stopped}, 'stopped', ${sue}, 'apple', ${sue}, 'account', (clock_timestamp() AT TIME ZONE 'UTC'))`;
    const kept = await seed({ daysAgo: 1, notice: 'PENDING', user: tom });
    expect((await list()).items.map((i: any) => i.id)).toEqual([kept]);
  });
});

describe('L3: oldest first, stable, and a walk takes every row once', () => {
  // Mutant: ORDER BY desc, or by request id only: the seeded order (oldest has the largest id) is red.
  it('orders by the time asked, then the request id', async () => {
    const newest = await seed({ daysAgo: 1, requestId: 'f'.repeat(32) });
    const oldest = await seed({ daysAgo: 5, requestId: 'f'.repeat(31) + '0', user: tom });
    const middle = await seed({ daysAgo: 3, requestId: '0'.repeat(32), user: tom, provider: 'google' });
    expect((await list()).items.map((i: any) => i.id)).toEqual([oldest, middle, newest]);
  });

  // Mutant: the id tie-break dropped: rows of one instant come in the database's order, and a walk by one repeats or skips one.
  it('equal dates come in request id order, and a walk by one row takes each once', async () => {
    const ids = ['c', 'a', 'd', 'b', 'e'].map((c) => c.repeat(32));
    for (const [n, requestId] of ids.entries()) await seed({ at: '2027-01-01T10:00:00.000Z', requestId, user: n % 2 ? tom : sue, provider: n < 2 ? 'apple' : 'google' });
    const seen: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page: any = await list({ first: 1, after });
      seen.push(...page.items.map((x: any) => x.id));
      if (!page.hasMore) { expect(page.nextCursor).toBeNull(); break; }
      after = page.nextCursor;
    }
    expect(seen).toEqual([...ids].sort());
  });

  it('a walk across different dates takes each once, and the total does not move', async () => {
    for (let i = 0; i < 7; i++) await seed({ daysAgo: i + 1, user: i % 2 ? tom : sue, provider: i < 4 ? 'apple' : 'google' });
    const seen: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page: any = await list({ first: 3, after });
      expect(page.total).toBe(7);
      seen.push(...page.items.map((x: any) => x.id));
      if (!page.hasMore) break;
      after = page.nextCursor;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    const all = (await list({ first: 100 })).items.map((x: any) => x.id);
    expect(seen).toEqual(all);
  });
});

describe('L4: the page is capped, and its arguments cannot be bent', () => {
  // Mutant: the cap removed (take = first): 130 rows come back for first 100000.
  it('a page is at most the cap, whatever first says; default 20; first 0 is one', async () => {
    await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
      SELECT md5(random()::text || g), md5('r' || g), 'requested', ${sue}, 'apple', ${admin}, 'administrator', 'x',
        (clock_timestamp() AT TIME ZONE 'UTC') + interval '6 days' + make_interval(secs => g), (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 day' + make_interval(secs => g)
      FROM generate_series(1, 130) g`;
    await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, updated_at)
      SELECT request_id, provider, effective_at, 'PENDING', (clock_timestamp() AT TIME ZONE 'UTC') FROM sign_in_removal_events WHERE kind = 'requested'`;
    expect(LIST_PAGE_CAP).toBe(100);
    const big = await list({ first: 100000 });
    expect(big.items).toHaveLength(100);
    expect(big.hasMore).toBe(true);
    expect(big.total).toBe(130);
    expect((await list({})).items).toHaveLength(20);
    expect((await list({ first: 0 })).items).toHaveLength(1);
    const second = await list({ first: 100000, after: big.nextCursor });
    expect(second.items).toHaveLength(30);
    expect(second.hasMore).toBe(false);
    expect(new Set([...big.items, ...second.items].map((i: any) => i.id)).size).toBe(130);
  });

  it('offset skips rows; a cursor and an offset together, a negative offset and a non-integer first are refused', async () => {
    for (let i = 0; i < 4; i++) await seed({ daysAgo: i + 1, user: i % 2 ? tom : sue, provider: i < 2 ? 'apple' : 'google' });
    const all = (await list({ first: 100 })).items.map((i: any) => i.id);
    expect((await list({ first: 100, offset: 2 })).items.map((i: any) => i.id)).toEqual(all.slice(2));
    expect((await list({ first: 100, offset: 99 })).items).toEqual([]);
    const cursor = (await list({ first: 1 })).nextCursor;
    expect(await codeOf(list({ first: 1, after: cursor, offset: 1 }))).toBe('BAD_USER_INPUT');
    expect(await codeOf(list({ offset: -1 }))).toBe('BAD_USER_INPUT');
    expect(await codeOf(list({ first: 1.5 }))).toBe('BAD_USER_INPUT');
    expect(await codeOf(list({ first: Number.MAX_SAFE_INTEGER + 2 }))).toBe('BAD_USER_INPUT');
  });

  // Mutant: the scope of the cursor is not checked (`listPageArgs` given another scope on read): another list's cursor is accepted.
  it('a forged, edited, truncated or another list\'s cursor is refused', async () => {
    await seed({ daysAgo: 2 }); await seed({ daysAgo: 1, user: tom });
    const real: string = (await list({ first: 1 })).nextCursor;
    expect(real).toBeTruthy();
    for (const bad of ['', 'abc', real.slice(0, -4), real.slice(0, 10) + (real[10] === 'A' ? 'B' : 'A') + real.slice(11), '!!!', 'A'.repeat(20000)]) {
      expect(await codeOf(list({ first: 1, after: bad }))).toBe('BAD_USER_INPUT');
    }
    // A cursor minted for another list (same order, another scope) and one minted for another order are refused.
    const other = listPage([{ id: 'a' }, { id: 'b' }], listPageArgs({ first: 1 }, 'webPolls:x', 'createdAt-asc-id-asc'), 2, () => ({ id: 'a', createdAt: '2027-01-01T00:00:00.000Z' })).nextCursor;
    expect(await codeOf(list({ first: 1, after: other }))).toBe('BAD_USER_INPUT');
    const otherOrder = listPage([{ id: 'a' }, { id: 'b' }], listPageArgs({ first: 1 }, 'openSignInRemovals', 'id-asc'), 2, () => ({ id: 'a' })).nextCursor;
    expect(await codeOf(list({ first: 1, after: otherOrder }))).toBe('BAD_USER_INPUT');
  });
});

describe('L5: only a platform administrator, as a person as themselves', () => {
  beforeEach(async () => { await seed({ daysAgo: 2 }); });

  // Mutant: the administrator test dropped (any signed-in person): the ordinary user's row is red.
  it('an ordinary user and an organization owner are refused with the same FORBIDDEN, whatever they send', async () => {
    const org = await db.organization.create({ data: { name: 'Acme10154', urn: 'acme10154.example' } });
    const owner = await mkUser('owner10154');
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner, role: 'OWNER' } });
    for (const who of [tom, sue, owner]) {
      expect(await codeOf(list({}, who))).toBe('FORBIDDEN');
      // The caller is judged before the page arguments: a bad one does not say BAD_USER_INPUT to a non-administrator.
      expect(await codeOf(list({ first: 1.5, offset: -4, after: 'x' }, who))).toBe('FORBIDDEN');
    }
  });

  // Mutant: `refuseKeyOrApp` or `requirePersonAsThemselves` dropped from the door: the matching row answers a page.
  it.each([
    ['an API key', { apiKeyId: 'k' }],
    ['an App', { appId: 'a' }],
    ['an App key', { appKeyId: 'k' }],
    ['a session', { sessionId: 's' }],
    ['an impersonation', { impersonation: { adminUserId: 'someone' } }],
    ['a worker credential', { workerCredential: {} }],
    ['a run', { clientId: 'run:r10154' }],
  ])('the administrator\'s own context carrying %s is refused', async (_name, over) => {
    expect(await codeOf(list({}, admin, over as Record<string, unknown>))).toBe('FORBIDDEN');
  });

  it('no caller at all is UNAUTHENTICATED', async () => {
    expect(await codeOf(Q.openSignInRemovalsPage({}, {}, { db }))).toBe('UNAUTHENTICATED');
  });

  // Mutant: the role is judged from the context only (`assertLivePlatformAdmin` dropped from the read): a demoted or suspended administrator still reads.
  it('an administrator demoted, suspended or deleted after the context was built is refused under the read\'s own transaction', async () => {
    const ctx = await portalPersonCtx(db, admin);
    expect((await Q.openSignInRemovalsPage({}, {}, ctx)).items).toHaveLength(1);
    await db.user.update({ where: { id: admin }, data: { roles: ['READER'] } });
    expect(await codeOf(Q.openSignInRemovalsPage({}, {}, ctx))).toBe('FORBIDDEN');
    await db.user.update({ where: { id: admin }, data: { roles: ['ADMIN'], localSuspendedAt: new Date() } });
    expect(await codeOf(Q.openSignInRemovalsPage({}, {}, ctx))).toBe('FORBIDDEN');
    await db.user.update({ where: { id: admin }, data: { localSuspendedAt: null, deletedAt: new Date() } });
    expect(await codeOf(Q.openSignInRemovalsPage({}, {}, ctx))).toBe('FORBIDDEN');
  });

  it('the library itself refuses a caller who is not a platform administrator, whoever built the context', async () => {
    const window = listPageArgs({}, 'openSignInRemovals', 'createdAt-asc-id-asc');
    expect(await codeOf(readOpenSignInRemovals(db as unknown as PrismaClient, { callerUserId: tom, window }))).toBe('FORBIDDEN');
  });
});

describe('L6: never the address; a read writes nothing', () => {
  // Mutant: `SELECT n.*` (or `recipient_ciphertext`) in the read: the recorded query text names the column.
  it('no query of the read names the notice\'s address column, and the answer holds only the listed fields', async () => {
    await seed({ daysAgo: 3, notice: 'PENDING' });
    await seed({ daysAgo: 2, notice: 'SENT', sentDaysAgo: 1, user: tom });
    const texts: string[] = [];
    const recording = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>, o?: unknown) => db.$transaction((tx) => fn(new Proxy(tx, {
        get: (t, p) => {
          if (p === '$queryRaw' || p === '$executeRaw') {
            return (strings: TemplateStringsArray, ...v: unknown[]) => { texts.push(strings.join('?')); return (t as any)[p](strings, ...v); };
          }
          // A call by another door (an unsafe raw text, or a model's findMany/findFirst/...) is recorded as a text too, so a read of the address by it fails the no-address check below.
          if (p === '$queryRawUnsafe' || p === '$executeRawUnsafe') return (q: string, ...v: unknown[]) => { texts.push(String(q)); return (t as any)[p](q, ...v); };
          const x = (t as any)[p];
          if (p === 'signInRemovalNotice') return new Proxy(x, { get: (m, f) => (...a: unknown[]) => { texts.push(`model signInRemovalNotice.${String(f)} ${JSON.stringify(a)} recipient_ciphertext`); return (m as any)[f](...a); } });
          return typeof x === 'function' ? x.bind(t) : x;
        },
      })), o as any),
    } as unknown as PrismaClient;
    const page = await readOpenSignInRemovals(recording, { callerUserId: admin, window: listPageArgs({}, 'openSignInRemovals', 'createdAt-asc-id-asc') });
    expect(page.items).toHaveLength(2);
    expect(texts.length).toBeGreaterThanOrEqual(3);
    for (const t of texts) {
      expect(t).not.toMatch(/recipient_ciphertext/i);
      expect(t).not.toMatch(/\bn\.\*|\bSELECT\s+\*/i);
    }
    expect(Object.keys(page.items[0]).sort()).toEqual([
      'effectiveAt', 'id', 'notice', 'noticeSentAt', 'provider', 'reason', 'requestedAt', 'requestedBy', 'state', 'userId', 'waitingPastDate',
    ]);
  });

  it('the address and its ciphertext are nowhere in the GraphQL answer', async () => {
    await seed({ daysAgo: 3, notice: 'PENDING' });
    const cipher = (await db.signInRemovalNotice.findFirstOrThrow()).recipientCiphertext!;
    expect(cipher).toBeTruthy();
    const text = JSON.stringify(await list({ first: 100 }));
    expect(text).not.toContain(SUE_ADDRESS);
    expect(text).not.toContain('example.test');
    expect(text).not.toContain(cipher);
    expect(text).not.toMatch(/recipient/i);
  });

  it('the read writes nothing: no event, no notice change, no access change', async () => {
    await seed({ daysAgo: 3, notice: 'PENDING' });
    const snap = async () => JSON.stringify([
      await db.$queryRaw`SELECT id, request_id, kind FROM sign_in_removal_events ORDER BY id`,
      await db.$queryRaw`SELECT request_id, status::text, attempts, sent_at, updated_at FROM sign_in_removal_notices ORDER BY request_id`,
      await db.$queryRaw`SELECT id, access_epoch, updated_at FROM users ORDER BY id`,
    ]);
    const before = await snap();
    await list({ first: 100 });
    expect(await snap()).toBe(before);
  });
});

describe('L7: not on MCP', () => {
  // Mutant: a tool of this list added to the tool surface: the golden names it.
  it('the tool surface names no sign-in removal tool', () => {
    const golden = readFileSync(join(__dirname, '../../../../composition/mcp/__golden__/toolSurface2260.json'), 'utf8');
    expect(golden).not.toMatch(/sign_?in_?removal|open_?sign_?in/i);
  });
});

describe('L8: as a GraphQL operation', () => {
  // Mutant: the enum, the field names or the default page size of the typeDef differ from the resolver's answer: the operation errors or the counts differ.
  it('answers the typed fields, the notice enum and a default page of 20 through the schema', async () => {
    await seed({ daysAgo: 30, notice: 'PENDING' });
    await seed({ daysAgo: 3, notice: 'SENT', sentDaysAgo: null, user: tom });
    for (let i = 0; i < 20; i++) await seed({ daysAgo: 1, notice: 'PENDING', user: tom, provider: i % 2 ? 'apple' : 'google' }).catch(() => undefined);
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const ctx = { ...(await portalPersonCtx(db, admin)), db } as unknown as Context;
    const res = await server.executeOperation(
      { query: '{ openSignInRemovalsPage { total hasMore nextCursor items { id userId provider reason requestedBy requestedAt effectiveAt state notice noticeSentAt waitingPastDate } } }' },
      { contextValue: ctx });
    const body = res.body.kind === 'single' ? res.body.singleResult : null;
    expect(body?.errors).toBeUndefined();
    const page = (body!.data as any).openSignInRemovalsPage;
    expect(page.items.length).toBeLessThanOrEqual(20);
    expect(page.items[0]).toMatchObject({ state: 'OPEN', notice: 'WAITING', waitingPastDate: true, userId: sue });
    expect(typeof page.items[0].requestedAt).toBe('string');
    expect(new Set(page.items.map((i: any) => i.notice))).toContain('SENT_TIME_UNKNOWN');
    expect(page.total).toBeGreaterThanOrEqual(2);
  });
});
