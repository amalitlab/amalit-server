/**
 * #3232 (cor:api:120:05, with :04): keyset continuation of `appKeysPage` and `myUserApiKeysPage`, alongside offset.
 * Pins: the skip the cursor fixes (and the offset path still shows it), insert-only / delete-only walks, the cursor
 * binding (list, App or user, includeHidden) refused identically to a tampered one, the gate re-run on every page,
 * the shape refusals (`after` with `offset`, with `limit` <= 0) before any read, and a count-only page's null cursor.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { getComplexity, simpleEstimator } from 'graphql-query-complexity';
import { buildSchema, parse } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { amalitListEstimator } from '../../../../../composition/api/graphql/admissionComplexity.js';
import { listPage } from '../../../../../shared/lib/listPage.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { FULL_ADMISSION_TABLES } from '../../../../../composition/api/graphql/fullAdmissionTables.js';

const Q = resolvers.Query as any;
const T0 = Date.UTC(2026, 0, 1);
const at = (i: number) => new Date(T0 + i * 1000);

async function refusal(p: Promise<unknown>): Promise<{ code: unknown; message: string } | null> {
  try { await p; } catch (e) { const err = e as GraphQLError; return { code: err.extensions?.code, message: err.message }; }
  return null;
}

describe('key list cursors (#3232)', () => {
  let user: string; let other: string; let admin: string; let appId: string; let otherAppId: string;
  const uctx = (userId = user): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
  const actx = (userId = admin): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

  const appKey = (i: number, over: Record<string, unknown> = {}) => ({ id: `k${String(i).padStart(3, '0')}`, appId, keyHash: generateId(), keyPreview: 't', createdAt: at(i), ...over });
  const userKey = (i: number, over: Record<string, unknown> = {}) => ({ id: `u${String(i).padStart(3, '0')}`, userId: user, keyHash: generateId(), keyPreview: 't', oauthScopes: [], createdAt: at(i), ...over });
  const appPage = (args: Record<string, unknown>, ctx = actx()) => Q.appKeysPage({}, { appRef: appId, ...args }, ctx);
  const userPage = (args: Record<string, unknown>, ctx = uctx()) => Q.myUserApiKeysPage({}, args, ctx);

  beforeEach(async () => {
    await cleanDb(db);
    const mk = async (h: string) => (await db.user.create({ data: { id: generateId(), handle: `${h}-${generateId()}`, roles: ['READER'] } })).id;
    [user, other, admin] = [await mk('kc-u'), await mk('kc-o'), await mk('kc-a')];
    const org = await db.organization.create({ data: { urn: `kc-${generateId()}`, name: 'Key cursors' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
    appId = (await db.app.create({ data: { urn: `${org.urn}:a`, name: 'A', organizationId: org.id } })).id;
    otherAppId = (await db.app.create({ data: { urn: `${org.urn}:b`, name: 'B', organizationId: org.id } })).id;
  });
  afterEach(() => vi.restoreAllMocks());

  /** Follow nextCursor from page one, running `between` after each page; returns ids in order. */
  async function follow(read: (a: Record<string, unknown>) => Promise<any>, size: number, between: (n: number) => Promise<void> = async () => {}) {
    const ids: string[] = [];
    let page = await read({ limit: size });
    for (let n = 1; ; n++) {
      expect(n, 'the walk must end').toBeLessThan(50);
      expect(page.nextCursor === null || (typeof page.nextCursor === 'string' && page.nextCursor.length > 0)).toBe(true);
      ids.push(...page.items.map((k: any) => k.id));
      if (page.nextCursor === null) { expect(page.hasMore).toBe(false); return ids; }
      expect(page.hasMore).toBe(true);
      await between(n);
      page = await read({ limit: size, after: page.nextCursor });
    }
  }

  describe('appKeysPage', () => {
    beforeEach(async () => { await db.appKey.createMany({ data: Array.from({ length: 10 }, (_, i) => appKey(i)) }); });

    it('revoke one read key and create another between pages: every live key once; offset skips one (the reason)', async () => {
      // newest first: k009..k000. Page one (size 4) = k009..k006.
      const ids = await follow(a => appPage(a), 4, async n => {
        if (n === 1) {
          await db.appKey.update({ where: { id: 'k008' }, data: { revokedAt: new Date() } });
          await db.appKey.create({ data: appKey(99) });
        }
      });
      // k099 is newer than the anchor so is correctly not on a later page; k008 was already read.
      expect(ids).toEqual(['k009', 'k008', 'k007', 'k006', 'k005', 'k004', 'k003', 'k002', 'k001', 'k000']);
      // The same revoke on offsets loses a live key: page two starts one row late.
      await db.appKey.deleteMany({}); await db.appKey.createMany({ data: Array.from({ length: 10 }, (_, i) => appKey(i)) });
      const first = await appPage({ limit: 4, offset: 0 });
      await db.appKey.update({ where: { id: 'k008' }, data: { revokedAt: new Date() } });
      const second = await appPage({ limit: 4, offset: 4 });
      expect([...first.items, ...second.items].map((k: any) => k.id)).not.toContain('k005');
    });

    it('insert-only and delete-only variants: no skip, no repeat; an anchor revoked meanwhile still continues', async () => {
      const reseed = async () => { await db.appKey.deleteMany({}); await db.appKey.createMany({ data: Array.from({ length: 10 }, (_, i) => appKey(i)) }); };
      const all = ['k009', 'k008', 'k007', 'k006', 'k005', 'k004', 'k003', 'k002', 'k001', 'k000'];
      expect(await follow(a => appPage(a), 3, async n => { if (n === 1) await db.appKey.create({ data: appKey(50) }); })).toEqual(all);
      await reseed();
      // the anchor of page one (k007) is revoked before page two
      expect(await follow(a => appPage(a), 3, async n => { if (n === 1) await db.appKey.update({ where: { id: 'k007' }, data: { revokedAt: new Date() } }); })).toEqual(all);
      await reseed();
      expect(await follow(a => appPage(a), 3, async n => { if (n === 1) await db.appKey.deleteMany({ where: { id: { in: ['k006', 'k005'] } } }); }))
        .toEqual(['k009', 'k008', 'k007', 'k004', 'k003', 'k002', 'k001', 'k000']);
    });

    it('keys sharing one createdAt walk with no repeat or gap', async () => {
      await db.appKey.deleteMany({});
      await db.appKey.createMany({ data: Array.from({ length: 9 }, (_, i) => appKey(i, { createdAt: at(0) })) });
      expect(await follow(a => appPage(a), 2)).toEqual(['k008', 'k007', 'k006', 'k005', 'k004', 'k003', 'k002', 'k001', 'k000']);
    });

    it('total stays exact on every page; nextCursor is null exactly at the end; an offset page carries a cursor too', async () => {
      const p1 = await appPage({ limit: 10 });
      expect(p1).toMatchObject({ total: 10, hasMore: false, nextCursor: null });
      const p = await appPage({ limit: 4, offset: 4 });
      expect(p.nextCursor).toEqual(expect.any(String));
      const next = await appPage({ limit: 4, after: p.nextCursor });
      expect(next.items.map((k: any) => k.id)).toEqual(['k001', 'k000']);
      expect(next).toMatchObject({ total: 10, nextCursor: null });
    });

    it('a cursor with offset, or with limit 0 / -1, is BAD_USER_INPUT with nothing read; limit 0 alone stays count-only', async () => {
      const { nextCursor } = await appPage({ limit: 4 });
      const find = vi.spyOn(db.appKey, 'findMany'); const count = vi.spyOn(db.appKey, 'count'); const tx = vi.spyOn(db, '$transaction');
      const app = vi.spyOn(db.app, 'findUniqueOrThrow');
      for (const bad of [{ offset: 0 }, { offset: 3 }, { limit: 0 }, { limit: -1 }]) {
        expect(await refusal(appPage({ after: nextCursor, ...bad }))).toEqual({ code: 'BAD_USER_INPUT', message: 'Invalid page cursor or size.' });
      }
      expect(find).not.toHaveBeenCalled(); expect(count).not.toHaveBeenCalled(); expect(tx).not.toHaveBeenCalled(); expect(app).not.toHaveBeenCalled();
      expect(await appPage({ limit: 0 })).toEqual({ items: [], total: 10, hasMore: true, nextCursor: null });
    });

    it('a tampered cursor, another App\'s, another list\'s and a cursor for a different size field are refused byte-identically', async () => {
      await db.appKey.createMany({ data: Array.from({ length: 6 }, (_, i) => ({ ...appKey(i), id: `b${i}`, appId: otherAppId })) });
      const mine = (await appPage({ limit: 4 })).nextCursor as string;
      const theirs = (await Q.appKeysPage({}, { appRef: otherAppId, limit: 4 }, actx())).nextCursor as string;
      await db.userApiKey.createMany({ data: Array.from({ length: 6 }, (_, i) => userKey(i)) });
      const userList = (await userPage({ limit: 4 })).nextCursor as string;
      const flip = mine.slice(0, -2) + (mine.endsWith('AA') ? 'BB' : 'AA');
      const results = await Promise.all([flip, theirs, userList, 'not-a-cursor', '', mine + 'x'].map(c => refusal(appPage({ after: c }))));
      for (const r of results) expect(r).toEqual({ code: 'BAD_USER_INPUT', message: 'Invalid page cursor or size.' });
      expect(await refusal(appPage({ after: mine }))).toBeNull();
    });

    it('re-runs the inventory gate on every page: a caller who lost the right between pages is refused on page 2', async () => {
      const outsider = actx(other);
      const p1 = await appPage({ limit: 4 });
      const gateless = await refusal(appPage({ limit: 4 }, outsider));
      expect(gateless).not.toBeNull();
      expect(await refusal(appPage({ after: p1.nextCursor }, outsider))).toEqual(gateless);
      await db.orgMember.deleteMany({ where: { userId: admin } });
      expect(await refusal(appPage({ after: p1.nextCursor }))).toEqual(gateless);
    });
  });

  describe('myUserApiKeysPage', () => {
    beforeEach(async () => { await db.userApiKey.createMany({ data: Array.from({ length: 10 }, (_, i) => userKey(i)) }); });

    it('hide one read key and create another between pages (includeHidden false): every visible key once', async () => {
      const ids = await follow(a => userPage(a), 4, async n => {
        if (n === 1) {
          await db.userApiKey.update({ where: { id: 'u008' }, data: { hiddenAt: new Date() } });
          await db.userApiKey.create({ data: userKey(99) });
        }
      });
      expect(ids).toEqual(['u009', 'u008', 'u007', 'u006', 'u005', 'u004', 'u003', 'u002', 'u001', 'u000']);
    });

    it('revoked keys stay on the walk; a hidden anchor still continues; delete-only and insert-only do not skip', async () => {
      await db.userApiKey.update({ where: { id: 'u005' }, data: { revokedAt: new Date() } });
      expect(await follow(a => userPage(a), 3, async n => { if (n === 1) await db.userApiKey.update({ where: { id: 'u007' }, data: { hiddenAt: new Date() } }); }))
        .toEqual(['u009', 'u008', 'u007', 'u006', 'u005', 'u004', 'u003', 'u002', 'u001', 'u000']);
      // delete-only: two unread keys deleted after page one
      expect(await follow(a => userPage(a), 3, async n => { if (n === 1) await db.userApiKey.deleteMany({ where: { id: { in: ['u003', 'u002'] } } }); }))
        .toEqual(['u009', 'u008', 'u006', 'u005', 'u004', 'u001', 'u000']);
      expect((await userPage({ limit: 1 })).total).toBe(7);
      await db.userApiKey.createMany({ data: [userKey(3), userKey(2)] });
      // u007 is now hidden for good; a key created newer than the anchor is not on later pages, nothing else moves.
      expect(await follow(a => userPage(a), 3, async n => { if (n === 1) await db.userApiKey.create({ data: userKey(70) }); }))
        .toEqual(['u009', 'u008', 'u006', 'u005', 'u004', 'u003', 'u002', 'u001', 'u000']);
    });

    it('a cursor is bound to includeHidden, to the list and to the user; all refused as a tampered one', async () => {
      const hiddenOff = (await userPage({ limit: 4 })).nextCursor as string;
      const hiddenOn = (await userPage({ limit: 4, includeHidden: true })).nextCursor as string;
      const appList = (await (async () => { await db.appKey.createMany({ data: Array.from({ length: 6 }, (_, i) => appKey(i)) }); return appPage({ limit: 4 }); })()).nextCursor as string;
      const otherUser = (await userPage({ limit: 4 }, uctx(other)));
      expect(otherUser.nextCursor).toBeNull();
      const rows = await Promise.all([
        refusal(userPage({ after: hiddenOff, includeHidden: true })),
        refusal(userPage({ after: hiddenOn })),
        refusal(userPage({ after: appList })),
        refusal(userPage({ after: hiddenOff + 'A' })),
        refusal(userPage({ after: hiddenOff.slice(0, -2) + (hiddenOff.endsWith('AA') ? 'BB' : 'AA') })),
      ]);
      for (const r of rows) expect(r).toEqual({ code: 'BAD_USER_INPUT', message: 'Invalid page cursor or size.' });
      expect(await refusal(userPage({ after: hiddenOff }))).toBeNull();
      expect(await refusal(userPage({ after: hiddenOn, includeHidden: true }))).toBeNull();
    });

    it('another user\'s cursor is refused; the gate is re-run per page (no user, impersonation)', async () => {
      await db.userApiKey.createMany({ data: Array.from({ length: 6 }, (_, i) => ({ ...userKey(i), id: `o${i}`, userId: other })) });
      const mine = (await userPage({ limit: 4 })).nextCursor as string;
      const theirs = (await userPage({ limit: 4 }, uctx(other))).nextCursor as string;
      expect(await refusal(userPage({ after: theirs }))).toEqual({ code: 'BAD_USER_INPUT', message: 'Invalid page cursor or size.' });
      const noUser = await refusal(userPage({ limit: 4 }, { db, roles: ['READER'] } as Context));
      expect(await refusal(userPage({ after: mine }, { db, roles: ['READER'] } as Context))).toEqual(noUser);
      const imp = { ...uctx(), impersonation: { sessionId: generateId(), actorUserId: admin, orgId: generateId(), expiresAt: new Date(Date.now() + 60_000) } } as Context;
      const impRefusal = await refusal(userPage({ limit: 4 }, imp));
      expect(impRefusal).not.toBeNull();
      expect(await refusal(userPage({ after: mine }, imp))).toEqual(impRefusal);
    });

    it('shape refusals read nothing; limit 0 alone stays count-only with a null cursor', async () => {
      const { nextCursor } = await userPage({ limit: 4 });
      const find = vi.spyOn(db.userApiKey, 'findMany'); const tx = vi.spyOn(db, '$transaction');
      for (const bad of [{ offset: 0 }, { limit: 0 }, { limit: -1 }]) {
        expect(await refusal(userPage({ after: nextCursor, ...bad }))).toEqual({ code: 'BAD_USER_INPUT', message: 'Invalid page cursor or size.' });
      }
      expect(find).not.toHaveBeenCalled(); expect(tx).not.toHaveBeenCalled();
      expect(await userPage({ limit: 0 })).toEqual({ items: [], total: 10, hasMore: true, nextCursor: null });
    });
  });

  describe('the cost of a cursor (#3232 blind F1)', () => {
    const schema = buildSchema(typeDefs);
    const cost = (q: string) => getComplexity({ schema, query: parse(q), variables: {}, estimators: [amalitListEstimator({ maxCost: 200000, listFactor: 10 }, FULL_ADMISSION_TABLES), simpleEstimator({ defaultComplexity: 1 })] });
    it('a page with `after` costs exactly the page without it, and the size still caps at 200', () => {
      expect(cost('{ appKeysPage(appRef: "a", limit: 50, after: "x") { items { id } total nextCursor } }'))
        .toBe(cost('{ appKeysPage(appRef: "a", limit: 50) { items { id } total nextCursor } }'));
      expect(cost('{ myUserApiKeysPage(limit: 50, after: "x") { items { id } total nextCursor } }'))
        .toBe(cost('{ myUserApiKeysPage(limit: 50) { items { id } total nextCursor } }'));
      expect(cost('{ appKeysPage(appRef: "a", limit: 100000, after: "x") { items { id } } }'))
        .toBe(cost('{ appKeysPage(appRef: "a", limit: 200) { items { id } } }'));
    });
  });

  describe('a correctly scoped cursor with a forged payload (#3232 blind F2)', () => {
    /** Encrypts under the real key and scope, so only the payload check can refuse it. */
    const forge = (scope: string, last: Record<string, unknown>) => listPage([{}, {}], { take: 1, offset: 0, after: null, scope, order: 'createdAt-desc-id-desc' }, 2, () => last as never).nextCursor as string;
    it('control: the same forge with a valid payload at the same scope is accepted, so the refusals below come from the payload', async () => {
      await db.appKey.createMany({ data: [0, 1, 2].map(i => appKey(i)) });
      await db.userApiKey.createMany({ data: [0, 1, 2].map(i => userKey(i)) });
      const good = { id: 'k001', createdAt: at(1).toISOString() };
      expect(await refusal(appPage({ after: forge(`appKeysPage:${appId}`, good) }))).toBeNull();
      expect(await refusal(userPage({ after: forge(`myUserApiKeysPage:${user}:visible`, { ...good, id: 'u001' }) }))).toBeNull();
    });
    it.each([
      ['no createdAt', { id: 'k001' }],
      ['garbage createdAt', { id: 'k001', createdAt: 'garbage' }],
      ['non-ISO createdAt', { id: 'k001', createdAt: '2026-01-01' }],
      ['no id', { createdAt: '2026-01-01T00:00:00.000Z' }],
      ['empty id', { id: '', createdAt: '2026-01-01T00:00:00.000Z' }],
    ])('%s is BAD_USER_INPUT, not a 500', async (_n, last) => {
      const bad = { code: 'BAD_USER_INPUT', message: 'Invalid page cursor or size.' };
      expect(await refusal(appPage({ after: forge(`appKeysPage:${appId}`, last) }))).toEqual(bad);
      expect(await refusal(userPage({ after: forge(`myUserApiKeysPage:${user}:visible`, last) }))).toEqual(bad);
    });
  });
});
