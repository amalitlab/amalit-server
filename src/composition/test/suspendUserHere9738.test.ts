/**
 * amalit-server#9738 (Suspend on this server; QAQZ = a, Holger 2026-12-30). A platform administrator on a fresh portal
 * sign-in suspends a person here until a lift. The doors of #9623's table and the sign-in doors are pinned per mark in
 * suspensionStopsCredentials9623, suspendedSignIn, signInDoorPins9624 and passkeySignIn1897; this file pins the act: it
 * holds on a server with no registry and under the policy `ignore`; its mark is its own (the registry's lift does not lift
 * it, and the reverse); the last live administrator cannot be suspended; every refused caller is refused and learns
 * nothing; the record and the change commit together, a repeat changes nothing and is recorded, a lift is recorded; the
 * record never changes; the notice carries no reason; a request authenticated before the act decides nothing after it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { signJwt } = await import('../../modules/auth/auth/jwt.js');
const { USER_API_KEY_PREFIX, hashUserApiKey, resolveCredentialContextWithStatus } = await import('../../modules/auth/middleware/auth.js');
const { portalPersonCtx } = await import('../../modules/auth/test/portalPerson.js');
const { processUserAccessEndNotices } = await import('../../modules/auth/jobs/sendUserDeletionNotices.js');
const { accessEndNoticeContent, accessNoticeContentFor, suspensionNoticeContent } = await import('../../modules/auth/auth/email.js');
const { resolvers } = await import('../api/graphql/schema/resolvers.js');
const { createEndUserAccessMutations } = await import('../../modules/platform/api/graphql/schema/resolvers.endUserAccess.js');
const { applyChanges } = await import('../../modules/fed/lib/applyChange.js');
const { identityOf, joinFake, leaveFake } = await import('../../modules/fed/test/registryFixture.js');
const { userWithIdentity } = await import('../../modules/fed/test/registryFixture.js');
const { closeServerIfStarted, createServerOnCleanDb } = await import('./startServerFixture.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { PrismaClient } = await import('../../generated/prisma/index.js');
const { setUserSuspendedHere } = await import('../../modules/auth/controller/operations/suspendUserHere.js');
const { endUserAccess } = await import('../../modules/platform/controller/operations/endUserAccess.js');

let server: Server;
let base: string;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });

// The doors with no post-commit delivery: the tests drive the sender themselves (as endUserAccess9637 does).
const M = { ...(resolvers.Mutation as any), ...createEndUserAccessMutations(async () => {}) };
const Q = resolvers.Query as any;
const codeOf = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

interface World { sue: { id: string; email: string }; admin: { id: string }; olga: { id: string }; jwt: string; userKey: string }
let w: World;

const mkUser = (handle: string, roles: Array<'READER' | 'ADMIN' | 'OWNER'> = ['READER']) =>
  db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles } });
async function userKey(userId: string): Promise<string> {
  const raw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  await db.userApiKey.create({ data: { userId, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), oauthScopes: [] } });
  return raw;
}
const tokenOf = async (userId: string) => {
  const u = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { accessEpoch: true, email: true } });
  return signJwt({ sub: userId, ae: u.accessEpoch, roles: ['READER'], email: u.email ?? undefined });
};
async function seed(sueId?: string): Promise<World> {
  const tag = generateId().slice(-8).toLowerCase();
  const sue = sueId ? await db.user.update({ where: { id: sueId }, data: { email: `sue-${tag}@example.test` } }) : await mkUser(`sue-${tag}`);
  const admin = await mkUser(`adm-${tag}`, ['ADMIN']);
  const olga = await mkUser(`olga-${tag}`);
  return { sue: { id: sue.id, email: sue.email! }, admin, olga, jwt: await tokenOf(sue.id), userKey: await userKey(sue.id) };
}

const authStatus = async (bearer: string): Promise<string | undefined> => {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ authenticationStatus }' }),
  });
  const json = await res.json() as { data?: { authenticationStatus?: string }; errors?: Array<{ extensions?: { code?: string } }> };
  return json.data?.authenticationStatus ?? json.errors?.[0]?.extensions?.code;
};

/** The codes the loser of a race between two administrators suspending each other may read (#10002). */
const LOSER_CODES = ['FORBIDDEN', 'LAST_PLATFORM_ADMIN', 'ACCOUNT_SUSPENDED'];

const suspendHere = async (userRef: string, reason = 'abuse report', actor = w.admin.id) =>
  M.suspendUserHere({}, { userRef, reason }, await portalPersonCtx(db, actor));
const liftHere = async (userRef: string, reason = 'resolved', actor = w.admin.id) =>
  M.liftUserSuspensionHere({}, { userRef, reason }, await portalPersonCtx(db, actor));

describe('#9738 on a server with no registry (an island)', () => {
  beforeEach(async () => { await cleanDb(db); w = await seed(); });

  it('a suspension refuses the person\'s token and key with ACCOUNT_SUSPENDED; the lift restores both; nothing is revoked', async () => {
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
    const s = await suspendHere(w.sue.id);
    expect(s).toMatchObject({ userId: w.sue.id, changed: true });
    expect(s.suspendedAt).toBeInstanceOf(Date);
    expect(await authStatus(w.jwt)).toBe('ACCOUNT_SUSPENDED');
    expect(await authStatus(w.userKey)).toBe('ACCOUNT_SUSPENDED');
    expect(await authStatus(await userKey(w.olga.id))).toBe('AUTHENTICATED');
    expect(await db.userApiKey.count({ where: { userId: w.sue.id, revokedAt: null } })).toBe(1);

    expect(await liftHere(w.sue.id)).toMatchObject({ userId: w.sue.id, suspendedAt: null, changed: true });
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
    expect(await authStatus(w.userKey)).toBe('AUTHENTICATED');
  });

  it('amalit-server#9979: suspend and lift deliver from the door under the one tag; a throw at once or a rejection never fails the act', async () => {
    const SEND_FAILED = '[user-access-end-notice] post-commit send failed:';
    const logged: unknown[][] = [];
    const quiet = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args); });
    try {
      const ctx = async () => portalPersonCtx(db, w.admin.id);
      const cases: Array<['rejects' | 'throws at once', () => Promise<unknown>]> = [
        ['rejects', async () => { throw new Error('mail provider down'); }],
        ['throws at once', (() => { throw new Error('sender not built'); }) as () => Promise<unknown>],
      ];
      for (const [reason, deliver] of cases) {
        const doors = createEndUserAccessMutations(deliver);
        expect(await doors.suspendUserHere({}, { userRef: w.sue.id, reason }, await ctx())).toMatchObject({ userId: w.sue.id });
        expect(await doors.liftUserSuspensionHere({}, { userRef: w.sue.id, reason }, await ctx())).toMatchObject({ userId: w.sue.id, suspendedAt: null });
      }
      await vi.waitFor(() => expect(logged.filter((args) => args[0] === SEND_FAILED)).toHaveLength(4));
      // Nothing is logged under the tag the suspension door used before.
      expect(logged.some((args) => String(args[0]).includes('[user-suspension-notice]'))).toBe(false);
    } finally { quiet.mockRestore(); }
  });

  it('it holds under the registry policy `ignore` too', async () => {
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'ignore');
    try {
      await suspendHere(w.sue.id);
      expect(await authStatus(w.userKey)).toBe('ACCOUNT_SUSPENDED');
    } finally { vi.unstubAllEnvs(); }
  });

  it('a request authenticated before the act decides nothing after it', async () => {
    const before = await portalPersonCtx(db, w.sue.id);
    await suspendHere(w.sue.id);
    expect(await codeOf(M.createUserApiKey({}, { label: 'late' }, before))).toBe('ACCOUNT_SUSPENDED');
    expect(await db.userApiKey.count({ where: { userId: w.sue.id } })).toBe(1);
  });

  it('a suspended administrator acts for no one, judged again under the locks', async () => {
    const other = await mkUser(`adm2-${generateId().slice(-6).toLowerCase()}`, ['ADMIN']);
    const ctx = await portalPersonCtx(db, w.admin.id);
    await suspendHere(w.admin.id, 'leave', other.id);
    expect(await codeOf(M.suspendUserHere({}, { userRef: w.sue.id, reason: 'x' }, ctx))).toBe('FORBIDDEN');
    expect(await codeOf(M.endUserAccess({}, { userRef: w.sue.id, reason: 'x' }, ctx))).toBe('FORBIDDEN');
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
  });
});

describe('#9738: the last live administrator', () => {
  beforeEach(async () => { await cleanDb(db); w = await seed(); });

  it('cannot be suspended, by themself or by anyone; nothing changes and nothing is recorded', async () => {
    expect(await codeOf(suspendHere(w.admin.id, 'x', w.admin.id))).toBe('LAST_PLATFORM_ADMIN');
    expect((await db.user.findUniqueOrThrow({ where: { id: w.admin.id } })).localSuspendedAt).toBeNull();
    expect(await db.userAccessEndAudit.count()).toBe(0);
  });

  it('a suspended or deleted administrator does not count; an OWNER does', async () => {
    const tag = generateId().slice(-6).toLowerCase();
    const second = await mkUser(`adm2-${tag}`, ['ADMIN']);
    await suspendHere(second.id);
    expect(await codeOf(suspendHere(w.admin.id, 'x', w.admin.id))).toBe('LAST_PLATFORM_ADMIN');
    await db.user.update({ where: { id: second.id }, data: { localSuspendedAt: null, deletedAt: new Date() } });
    expect(await codeOf(suspendHere(w.admin.id, 'x', w.admin.id))).toBe('LAST_PLATFORM_ADMIN');
    const owner = await mkUser(`own-${tag}`, ['OWNER']);
    expect((await suspendHere(w.admin.id, 'x', owner.id)).changed).toBe(true);
  });

  it('two administrators each suspending themself at once: one is refused, one live administrator remains (10 rounds)', async () => {
    const second = await mkUser(`adm2-${generateId().slice(-6).toLowerCase()}`, ['ADMIN']);
    for (let round = 0; round < 10; round++) {
      await db.user.updateMany({ where: { id: { in: [w.admin.id, second.id] } }, data: { localSuspendedAt: null } });
      const codes = await Promise.all([
        codeOf(suspendHere(w.admin.id, 'x', w.admin.id)),
        codeOf(suspendHere(second.id, 'x', second.id)),
      ]);
      expect(codes.filter((c) => c === 'NO_ERROR')).toHaveLength(1);
      expect(await db.user.count({ where: { id: { in: [w.admin.id, second.id] }, localSuspendedAt: null } })).toBe(1);
    }
  });

  it('the loser whose own suspension committed first is refused at authentication, one of the codes the race row accepts (#10002)', async () => {
    const second = await mkUser(`adm2-${generateId().slice(-6).toLowerCase()}`, ['ADMIN']);
    expect((await suspendHere(second.id, 'x', w.admin.id)).changed).toBe(true);
    // The other administrator's request now finds its own account suspended before any resolver runs.
    expect(LOSER_CODES).toContain(await codeOf(suspendHere(w.admin.id, 'x', second.id)));
    expect((await db.user.findUniqueOrThrow({ where: { id: w.admin.id } })).localSuspendedAt).toBeNull();
  });

  it('two administrators suspending each other at once: one is refused, one live administrator remains', async () => {
    const second = await mkUser(`adm2-${generateId().slice(-6).toLowerCase()}`, ['ADMIN']);
    const [a, b] = await Promise.all([
      codeOf(suspendHere(second.id, 'x', w.admin.id)),
      codeOf(suspendHere(w.admin.id, 'x', second.id)),
    ]);
    // The second in line finds itself suspended (FORBIDDEN), or its target the last one live (LAST_PLATFORM_ADMIN), or, when the other's
    // suspension of it committed before its own request was authenticated, it is refused before the resolver runs (ACCOUNT_SUSPENDED).
    expect([a, b].filter((c) => c === 'NO_ERROR')).toHaveLength(1);
    expect(LOSER_CODES).toContain([a, b].find((c) => c !== 'NO_ERROR'));
    const live = await db.user.count({ where: { id: { in: [w.admin.id, second.id] }, localSuspendedAt: null } });
    expect(live).toBe(1);
  });
});

describe('#9738: its mark is its own', () => {
  const SUE = identityOf(0x9738);
  let fake: Awaited<ReturnType<typeof joinFake>>;
  beforeEach(async () => {
    fake = await joinFake();
    void fake;
    vi.stubEnv('REGISTRY_SUSPENSION_POLICY', 'block');
    const sue = await userWithIdentity(SUE, 'sue9738');
    w = await seed(sue.id);
  });
  afterEach(() => { leaveFake(); vi.unstubAllEnvs(); });

  it('an administrator the registry suspended does not count as live: the other cannot suspend themself', async () => {
    const reg = identityOf(0x97381);
    const other = await userWithIdentity(reg, 'adm9738');
    await db.user.update({ where: { id: other.id }, data: { roles: ['ADMIN'] } });
    const otherCtx = await portalPersonCtx(db, other.id);
    await applyChanges(db, [{ seq: 1, id: reg, change: 'suspended' }]);
    expect(await codeOf(suspendHere(w.admin.id, 'x', w.admin.id))).toBe('LAST_PLATFORM_ADMIN');
    // And that administrator acts for no one, judged again under the locks.
    expect(await codeOf(M.suspendUserHere({}, { userRef: w.sue.id, reason: 'x' }, otherCtx))).toBe('FORBIDDEN');
  });

  it("the registry's lift does not lift a suspension here, and a lift here does not lift the registry's", async () => {
    await suspendHere(w.sue.id);
    await applyChanges(db, [{ seq: 1, id: SUE, change: 'suspended' }]);
    await applyChanges(db, [{ seq: 2, id: SUE, change: 'lifted' }]);
    expect(await authStatus(w.userKey)).toBe('ACCOUNT_SUSPENDED');

    await applyChanges(db, [{ seq: 3, id: SUE, change: 'suspended' }]);
    await liftHere(w.sue.id);
    expect(await authStatus(w.userKey)).toBe('ACCOUNT_SUSPENDED');
    await applyChanges(db, [{ seq: 4, id: SUE, change: 'lifted' }]);
    expect(await authStatus(w.userKey)).toBe('AUTHENTICATED');
  });
});

describe('#9738: every caller but a platform administrator on a fresh portal sign-in is refused, and learns nothing', () => {
  beforeEach(async () => { await cleanDb(db); w = await seed(); });
  function req(bearer: string): Request { return { headers: { authorization: `Bearer ${bearer}` }, ip: '127.0.0.1' } as unknown as Request; }
  const REFUSED: Array<[string, () => Promise<object>, string]> = [
    ["the administrator's API key", async () => ({ db, ...(await resolveCredentialContextWithStatus(req(await userKey(w.admin.id)), db)).auth }), 'FRESH_SIGN_IN_REQUIRED'],
    ['an eleven-minute-old sign-in', async () => portalPersonCtx(db, w.admin.id, { ageMs: 11 * 60_000 }), 'FRESH_SIGN_IN_REQUIRED'],
    ['a worker session credential', async () => ({ ...(await portalPersonCtx(db, w.admin.id)), sessionId: 's', workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } }), 'FRESH_SIGN_IN_REQUIRED'],
    ['a run', async () => ({ ...(await portalPersonCtx(db, w.admin.id)), clientId: 'run:9738' }), 'FRESH_SIGN_IN_REQUIRED'],
    ['an impersonation', async () => ({ ...(await portalPersonCtx(db, w.admin.id)), impersonation: { sessionId: 'i', actorUserId: w.admin.id, orgId: 'o', expiresAt: new Date(Date.now() + 60_000) } }), 'FRESH_SIGN_IN_REQUIRED'],
    ['an App key', async () => ({ db, appId: 'a', appKeyId: 'k', roles: [], workerCredential: null }), 'UNAUTHENTICATED'],
    ['a person who is not a platform administrator, fresh', async () => portalPersonCtx(db, w.olga.id), 'FORBIDDEN'],
  ];

  it.each(REFUSED)('%s: refused for suspend and lift, the same for an account that does not exist; nothing changes', async (_n, build, code) => {
    const ctx = await build();
    for (const userRef of [w.sue.id, 'no-such-user']) {
      expect(await codeOf(M.suspendUserHere({}, { userRef, reason: 'x' }, ctx))).toBe(code);
      expect(await codeOf(M.liftUserSuspensionHere({}, { userRef, reason: 'x' }, ctx))).toBe(code);
    }
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
    expect(await db.userAccessEndAudit.count()).toBe(0);
  });

  it('an administrator gets BAD_USER_INPUT for a blank or over-long reason, USER_NOT_FOUND for no account', async () => {
    const admin = await portalPersonCtx(db, w.admin.id);
    expect(await codeOf(M.suspendUserHere({}, { userRef: w.sue.id, reason: '  ' }, admin))).toBe('BAD_USER_INPUT');
    expect(await codeOf(M.liftUserSuspensionHere({}, { userRef: w.sue.id, reason: 'x'.repeat(501) }, admin))).toBe('BAD_USER_INPUT');
    // The resolver map throws the ref's own error; the server answers it as USER_NOT_FOUND.
    expect(await codeOf(M.suspendUserHere({}, { userRef: 'no-such-user', reason: 'x' }, admin))).toMatch(/USER_NOT_FOUND/);
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
  });
});

describe('#9738: the record and the notice', () => {
  beforeEach(async () => { await cleanDb(db); w = await seed(); });

  it('the suspension time, and End access\'s revocation time, are stored as the instant they were, whatever zone the database session runs in', async () => {
    // A raw write of a JS Date into a `timestamp` column is converted through the session's zone; on a server that is not
    // UTC that stored it an hour off (train 464). This client's sessions alone run in Europe/Berlin (UTC+1 in winter).
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('options', '-c TimeZone=Europe/Berlin');
    // One connection, so the zone asserted below is read on the session the writes run in. That is all the assertion shows: a pooler between
    // this client and the database that gives each statement another server connection is not caught by it (it reads one session).
    url.searchParams.set('connection_limit', '1');
    const berlin = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      const [{ zone }] = await berlin.$queryRaw<Array<{ zone: string }>>`SELECT current_setting('TimeZone') AS zone`;
      expect(zone).toBe('Europe/Berlin');
      const act = (suspend: boolean) => setUserSuspendedHere(berlin, { actorUserId: w.admin.id, targetUserId: w.sue.id, reason: 'x', suspend });
      const sue = () => db.user.findUniqueOrThrow({ where: { id: w.sue.id }, select: { localSuspendedAt: true, updatedAt: true } });
      const suspended = Date.now();
      const first = await act(true);
      expect((await act(true)).suspendedAt).toEqual(first.suspendedAt);
      expect((await sue()).localSuspendedAt).toEqual(first.suspendedAt);
      expect(Math.abs((await sue()).updatedAt.getTime() - suspended)).toBeLessThan(60_000);
      // The lift binds no time for the mark (NULL) and the current one for updated_at.
      const lifted = Date.now();
      expect((await act(false)).suspendedAt).toBeNull();
      expect((await sue()).localSuspendedAt).toBeNull();
      expect(Math.abs((await sue()).updatedAt.getTime() - lifted)).toBeLessThan(60_000);

      // End access writes the same way (amalit-server#9637): the revocation of the account's keys, and the account's row.
      const olgaKey = await userKey(w.olga.id);
      const ended = Date.now();
      await endUserAccess(berlin, { actorUserId: w.admin.id, targetUserId: w.olga.id, reason: 'x', deliverNotices: async () => {} });
      const keys = await db.userApiKey.findMany({ where: { userId: w.olga.id, keyHash: hashUserApiKey(olgaKey) }, select: { revokedAt: true } });
      expect(keys).toHaveLength(1);
      expect(keys[0]!.revokedAt).not.toBeNull();
      expect(Math.abs(keys[0]!.revokedAt!.getTime() - ended)).toBeLessThan(60_000);
      const olga = await db.user.findUniqueOrThrow({ where: { id: w.olga.id }, select: { updatedAt: true } });
      expect(Math.abs(olga.updatedAt.getTime() - ended)).toBeLessThan(60_000);
    } finally {
      await berlin.$disconnect();
    }
  });

  it('suspend, a repeat and a lift are each recorded, with no counts; the notices carry no reason', async () => {
    const first = await suspendHere(w.sue.id, 'phishing from this account');
    const again = await suspendHere(w.sue.id, 'again');
    expect(again).toMatchObject({ changed: false });
    expect(again.suspendedAt).toEqual(first.suspendedAt);
    await liftHere(w.sue.id, 'cleared');
    expect((await liftHere(w.sue.id, 'twice')).changed).toBe(false);

    const rows = await Q.userAccessEndRecords({}, { userRef: w.sue.id }, await portalPersonCtx(db, w.admin.id));
    expect(rows.map((r: { act: string; reason: string }) => [r.act, r.reason])).toEqual([
      ['lift', 'twice'], ['lift', 'cleared'], ['suspend', 'again'], ['suspend', 'phishing from this account'],
    ]);
    expect(rows.map((r: { noticeStatus: string }) => r.noticeStatus)).toEqual(['UNAVAILABLE', 'PENDING', 'UNAVAILABLE', 'PENDING']);
    for (const r of rows) {
      expect(r).toMatchObject({ actorUserId: w.admin.id, userId: w.sue.id, accessEpoch: 0, organizationAppKeysListed: 0 });
      expect(Object.values(r.ended).every((n) => n === 0)).toBe(true);
    }

    const sent: Array<[string, string | undefined]> = [];
    await processUserAccessEndNotices(db, { configured: () => true, send: async (to, act) => { sent.push([to, act]); } });
    // The repeat and the lift of no suspension changed nothing: recorded, no notice.
    expect(sent.map(([, act]) => act).sort()).toEqual(['lift', 'suspend']);
    expect(new Set(sent.map(([to]) => to))).toEqual(new Set([w.sue.email]));
    for (const act of ['suspend', 'lift'] as const) expect(JSON.stringify(suspensionNoticeContent(act))).not.toMatch(/phishing|cleared/);
    // The sender picks the text by the record's act; a record from before the act column is End access's.
    expect(accessNoticeContentFor('suspend').subject).toMatch(/is suspended/);
    expect(accessNoticeContentFor('lift').subject).toMatch(/no longer suspended/);
    expect(accessNoticeContentFor('end-access')).toEqual(accessEndNoticeContent());
    expect(() => accessNoticeContentFor(undefined)).toThrow();
    expect(() => accessNoticeContentFor('pause')).toThrow();
  });

  it("a suspension's notice is never where an image from before #9738 sends End access's notices (BLIND F1)", async () => {
    await suspendHere(w.sue.id);
    await liftHere(w.sue.id);
    expect(await db.userAccessEndNotice.count()).toBe(0);
    expect(await db.userSuspensionNotice.count()).toBe(2);
    // End access's notice stays where it was, and goes out with its own text.
    await M.endUserAccess({}, { userRef: w.olga.id, reason: 'x' }, await portalPersonCtx(db, w.admin.id));
    expect(await db.userAccessEndNotice.count()).toBe(1);
    const sent: Array<string | undefined> = [];
    await processUserAccessEndNotices(db, { configured: () => true, send: async (_to, act) => { sent.push(act); } });
    expect(sent.sort()).toEqual(['end-access', 'lift', 'suspend']);
  });

  it('the migration does not lock or scan users beyond adding the column (BLIND F2)', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../../prisma/migrations/20261231180000_user_local_suspension/migration.sql', import.meta.url), 'utf8')
      .split('\n').filter((l) => !l.startsWith('--')).join('\n');
    expect(sql.match(/\busers\b/g)).toEqual(['users']);
    expect(sql).toContain('ALTER TABLE "users" ADD COLUMN "local_suspended_at" TIMESTAMP(3);');
    expect(sql).not.toMatch(/chk_users_access_epoch/);
  });

  it('the doors deliver the notice after the commit, and a failed delivery does not undo the act', async () => {
    const seen: number[] = [];
    const door = createEndUserAccessMutations(async () => { seen.push(await db.userSuspensionNotice.count()); });
    await door.suspendUserHere({}, { userRef: w.sue.id, reason: 'x' }, await portalPersonCtx(db, w.admin.id));
    await vi.waitFor(() => expect(seen).toEqual([1]));
    const failing = createEndUserAccessMutations(async () => { throw new Error('t9738 delivery'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await failing.liftUserSuspensionHere({}, { userRef: w.sue.id, reason: 'x' }, await portalPersonCtx(db, w.admin.id))).changed).toBe(true);
      await vi.waitFor(() => expect(errors).toHaveBeenCalled());
    } finally { errors.mockRestore(); }
    expect((await db.user.findUniqueOrThrow({ where: { id: w.sue.id } })).localSuspendedAt).toBeNull();
  });

  it('the record never changes', async () => {
    const { recordId } = await suspendHere(w.sue.id);
    await expect(db.userAccessEndAudit.update({ where: { id: recordId }, data: { reason: 'other' } })).rejects.toThrow(/append-only/);
    await expect(db.userAccessEndAudit.delete({ where: { id: recordId } })).rejects.toThrow(/append-only/);
  });

  it('the database refuses a suspension record with counts, and an End access record with no access number', async () => {
    const base = { actorUserId: w.admin.id, targetUserId: w.sue.id, reason: 'x', accessEpoch: 0, apiKeys: 0, connectedClientKeys: 0,
      workerCredentials: 0, hostLaunchPermissions: 0, ownedAppKeys: 0, signIns: 0, pendingSignIns: 0, pendingActs: 0, impersonations: 0, organizationAppKeysListed: 0 };
    await expect(db.userAccessEndAudit.create({ data: { ...base, id: generateId(), act: 'suspend', signIns: 1 } })).rejects.toThrow(/chk_user_access_end_audit_shape/);
    await expect(db.userAccessEndAudit.create({ data: { ...base, id: generateId(), act: 'end-access' } })).rejects.toThrow(/chk_user_access_end_audit_shape/);
    await expect(db.userAccessEndAudit.create({ data: { ...base, id: generateId(), act: 'pause' } })).rejects.toThrow(/chk_user_access_end_audit_shape/);
  });

  it('the record and the change commit together: a failing record leaves the person unsuspended', async () => {
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t9738_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 't9738 refused'; END $$`);
    await db.$executeRawUnsafe('CREATE TRIGGER t9738_fail BEFORE INSERT ON user_suspension_notices FOR EACH ROW EXECUTE FUNCTION t9738_fail()');
    try {
      await expect(suspendHere(w.sue.id)).rejects.toThrow(/t9738 refused/);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER t9738_fail ON user_suspension_notices');
      await db.$executeRawUnsafe('DROP FUNCTION t9738_fail()');
    }
    expect((await db.user.findUniqueOrThrow({ where: { id: w.sue.id } })).localSuspendedAt).toBeNull();
    expect(await authStatus(w.jwt)).toBe('AUTHENTICATED');
    expect(await db.userAccessEndAudit.count()).toBe(0);
  });

  it('erasing the account clears the mark', async () => {
    await suspendHere(w.sue.id);
    await M.deleteUser({}, { userRef: w.sue.id, reason: 'erasure request' }, await portalPersonCtx(db, w.admin.id));
    expect((await db.user.findUniqueOrThrow({ where: { id: w.sue.id } })).localSuspendedAt).toBeNull();
  });
});
