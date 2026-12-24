/**
 * #6959 (follow-ups of #5276; cor:dmo:060:22, paging cor:api:120:02): `Memory.appLinksPage` orders and counts in the database
 * (`createdAt`, then `appId`, then `attachedBy`; `total` a separate count over the same filter), mints handles for the page
 * only, stops judging when one judgement fails, and takes "can be detached now" from one place with `detachMemoryFromApp`.
 * The fixture is #5276's (resolvers.memoryAppLinks5276.test.ts): Acme's knowledge memory `guide`, Dana an Acme ADMIN.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { signJwt } from '../../../../auth/auth/jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

const spies = vi.hoisted(() => ({ mint: vi.fn(), judge: vi.fn(), realJudge: null as null | ((...a: never[]) => unknown) }));
vi.mock('../../../lib/appLinkHandle.js', async (orig) => {
  const real = await orig<typeof import('../../../lib/appLinkHandle.js')>();
  spies.mint.mockImplementation(real.mintAppLinkHandle);
  return { ...real, mintAppLinkHandle: spies.mint };
});
vi.mock('../../../lib/appMemoryLinks.js', async (orig) => {
  const real = await orig<typeof import('../../../lib/appMemoryLinks.js')>();
  spies.realJudge = real.judgeAppLinks as never;
  spies.judge.mockImplementation(real.judgeAppLinks);
  return { ...real, judgeAppLinks: spies.judge };
});
import { mintAppLinkHandle } from '../../../lib/appLinkHandle.js';

let server: Server;
let base: string;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

type Org = { id: string; urn: string; name: string };
let acme: Org;
let globex: Org;
let ann: string;
let gus: string;
let dana: string;
let rita: string;
let tutor: { id: string; urn: string; name: string };
let writer: { id: string; urn: string; name: string };
let guide: { id: string; urn: string };
const tokens = new Map<string, string>();

const sfx = () => generateId().slice(-8);
async function person(name: string, id: string = generateId()): Promise<string> {
  const u = await db.user.create({ data: { id, handle: `${name}-${sfx()}`, roles: ['READER'] } });
  tokens.set(u.id, await signJwt({ sub: u.id, roles: ['READER'] }));
  return u.id;
}
async function ask(userId: string | null, query: string, variables: Record<string, unknown> = {}) {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(userId ? { authorization: `Bearer ${tokens.get(userId)}` } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  const text = await response.text();
  return { text, body: JSON.parse(text) as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> } };
}
const LIST = `query($ref: ID!, $limit: Int, $offset: Int) { memory(ref: $ref) { id appLinksPage(limit: $limit, offset: $offset) {
  total items { linkHandle app { id urn name } attachedById attachedByHandle createdAt active } } } }`;
const list = (userId: string | null, ref: string, page: { limit?: number; offset?: number } = {}) => ask(userId, LIST, { ref, ...page });
const codeOf = (r: { body: { errors?: Array<{ extensions?: { code?: string } }> } }) => r.body.errors?.[0]?.extensions?.code;
const detachByHandle = (userId: string, memoryRef: string, h: string) =>
  ask(userId, 'mutation($m: ID!, $h: String) { detachMemoryFromApp(memoryRef: $m, linkHandle: $h) }', { m: memoryRef, h });

async function org(name: string): Promise<Org> {
  const { org: o } = await createDbOrgAndGraph(db, { orgName: `${name}-${sfx()}`, graphName: 'base' });
  return { id: o.id, urn: o.urn, name: o.name };
}
async function app(owner: Org, name: string) {
  const n = `${name}-${sfx()}`;
  return db.app.create({ data: { id: generateId(), organizationId: owner.id, name: n, urn: `${owner.urn}:${n}` } as never, select: { id: true, urn: true, name: true } });
}
const member = (o: Org, userId: string, role: 'READER' | 'ADMIN' | 'OWNER') => db.orgMember.create({ data: { organizationId: o.id, userId, role } });
const link = (appId: string, memoryId: string, attachedBy: string, createdAt?: Date) =>
  db.appMemoryLink.create({ data: { appId, memoryId, attachedBy, ...(createdAt ? { createdAt } : {}) } });
const knowledge = (owner: Org, name: string, data: Record<string, unknown> = {}) =>
  db.memory.create({
    data: { id: generateId(), name, urn: `${owner.urn}:${name}-${sfx()}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: owner.id, ...data } as never,
    select: { id: true, urn: true },
  });
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

beforeEach(async () => {
  await cleanDb(db);
  tokens.clear();
  spies.mint.mockClear();
  spies.judge.mockReset();
  spies.judge.mockImplementation(spies.realJudge as never);
  acme = await org('acme');
  globex = await org('globex');
  [ann, gus, dana, rita] = [await person('ann'), await person('gus'), await person('dana'), await person('rita')];
  await member(acme, ann, 'READER');
  await member(acme, gus, 'READER');
  await member(globex, gus, 'READER');
  await member(acme, dana, 'ADMIN');
  await member(acme, rita, 'READER');
  tutor = await app(acme, 'tutor');
  writer = await app(globex, 'writer');
  await db.appMember.create({ data: { appId: tutor.id, userId: ann, role: 'member' } });
  await db.appMember.create({ data: { appId: writer.id, userId: gus, role: 'member' } });
  guide = await knowledge(acme, 'guide');
});

/** `n` more Apps in Acme, each linked to `guide` by Ann, all at one instant unless `at` says otherwise. */
async function manyLinks(n: number, at: (i: number) => Date = () => new Date('2026-12-05T00:00:00Z')) {
  // Fixed ids of one shape (digits after a common prefix), so the expected order is the same under any database collation.
  const rows = Array.from({ length: n }, (_, i) => ({ id: `lnkapp${String(i).padStart(4, '0')}`, organizationId: acme.id, name: `m${i}-${sfx()}`, urn: `${acme.urn}:m${i}-${sfx()}` }));
  await db.app.createMany({ data: rows as never });
  await db.appMemoryLink.createMany({ data: rows.map((r, i) => ({ appId: r.id, memoryId: guide.id, attachedBy: ann, createdAt: at(i) })) });
  return rows.map((r) => r.id);
}

describe('#6959 1: performance, only the page is minted', () => {
  it('a limit of 3 over 30 links mints 3 handles; limit 0 mints none', async () => {
    await manyLinks(30);
    spies.mint.mockClear();
    const page = (await list(dana, guide.id, { limit: 3 })).body.data.memory.appLinksPage;
    expect(page.total).toBe(30);
    expect(page.items).toHaveLength(3);
    expect(spies.mint).toHaveBeenCalledTimes(3);
    spies.mint.mockClear();
    expect((await list(dana, guide.id, { limit: 0 })).body.data.memory.appLinksPage).toEqual({ total: 30, items: [] });
    expect(spies.mint).not.toHaveBeenCalled();
  });
});

describe('#6959 2: the order is createdAt, appId, attachedBy, in the database', () => {
  it('rows sharing one createdAt come in appId order; one App\'s two attachers in attachedBy order', async () => {
    const ids = await manyLinks(6);
    const second = await person('second');
    await member(acme, second, 'READER');
    await link(ids[0]!, guide.id, second, new Date('2026-12-05T00:00:00Z'));
    const items = (await list(dana, guide.id, { limit: 200 })).body.data.memory.appLinksPage.items as Array<{ linkHandle: string; attachedById: string | null; createdAt: string }>;
    const expected = [...ids.map((a) => [a, ann]), [ids[0]!, second]].sort((x, y) => cmp(x[0]!, y[0]!) || cmp(x[1]!, y[1]!));
    const handles = expected.map(([a]) => mintAppLinkHandle(guide.id, a!));
    expect(items.map((i) => i.linkHandle)).toEqual(handles);
  });

  it('two attachers of one App at one instant come in attachedBy order, the larger inserted first (LOCAL F1)', async () => {
    const [lo, hi] = [await person('lo', 'lnkusr0001'), await person('hi', 'lnkusr0002')];
    for (const u of [lo, hi]) { await member(acme, u, 'READER'); await db.appMember.create({ data: { appId: tutor.id, userId: u, role: 'member' } }); }
    const at = new Date('2026-12-05T00:00:00Z');
    await link(tutor.id, guide.id, hi, at);
    await link(tutor.id, guide.id, lo, at);
    const items = (await list(dana, guide.id)).body.data.memory.appLinksPage.items as Array<{ attachedById: string | null }>;
    expect(items.map((i) => i.attachedById)).toEqual([lo, hi]);
  });

  it('the database is asked for the total order createdAt, appId, attachedBy (the primary-key index returns attachedBy order by itself, so only the query can pin it)', async () => {
    await link(tutor.id, guide.id, ann, new Date('2026-12-05T00:00:00Z'));
    const seen: unknown[] = [];
    const spy = new Proxy(db, {
      get: (t, k) => k === 'appMemoryLink'
        ? new Proxy(t.appMemoryLink, { get: (m, f) => f === 'findMany' ? (a: any) => { if (a.orderBy) seen.push(a.orderBy); return m.findMany(a); } : (m as any)[f].bind(m) })
        : (t as any)[k],
    });
    const { memoryAppLinksPage } = await import('./resolvers.memoryAppLinks.js');
    await memoryAppLinksPage({ db: spy, userId: dana, roles: [] } as never, guide.id, { limit: 5 }, async () => true);
    expect(seen).toEqual([[{ createdAt: 'asc' }, { appId: 'asc' }, { attachedBy: 'asc' }]]);
  });

  it('a walk over all pages with several rows sharing one createdAt returns each row once, and their number is total', async () => {
    await manyLinks(23, (i) => (i < 15 ? new Date('2026-12-05T00:00:00Z') : new Date(Date.UTC(2026, 11, 6, 0, i))));
    await link(tutor.id, guide.id, ann, new Date('2026-12-01T00:00:00Z'));
    await link(writer.id, guide.id, gus, new Date('2026-12-05T00:00:00Z'));
    const seen: string[] = [];
    let total = -1;
    for (let offset = 0; offset < 30; offset += 4) {
      const page = (await list(dana, guide.id, { limit: 4, offset })).body.data.memory.appLinksPage;
      total = page.total;
      for (const i of page.items) seen.push(`${i.linkHandle}|${i.attachedById}|${i.createdAt}`);
    }
    expect(total).toBe(25);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });
});

describe('#6959 3: the worker pool stops at the first failure', () => {
  it('one failed judgement judges no further App and the field fails as a whole, never a partial page', async () => {
    await manyLinks(30);
    let calls = 0;
    spies.judge.mockImplementation(async () => {
      if (++calls === 1) throw new Error('judgement failed');
      await new Promise((r) => setTimeout(r, 40));
      return [];
    });
    const r = await list(dana, guide.id, { limit: 30 });
    expect(r.body.data?.memory?.appLinksPage ?? null).toBeNull();
    expect(r.body.errors?.length).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 300));
    expect(spies.judge.mock.calls.length).toBeLessThanOrEqual(8);
  });
});

describe('#6959 4: one predicate, "can be detached now", for the list and detach', () => {
  const handleOfWriter = () => mintAppLinkHandle(guide.id, writer.id);
  beforeEach(async () => { await link(writer.id, guide.id, gus); });
  const listed = async () => (await list(dana, guide.id)).body.data.memory.appLinksPage.total as number;

  it('App deleted: left out; detach answers FORBIDDEN as for an unknown App', async () => {
    await db.app.update({ where: { id: writer.id }, data: { deletedAt: new Date() } });
    expect(await listed()).toBe(0);
    expect(codeOf(await detachByHandle(dana, guide.id, handleOfWriter()))).toBe('FORBIDDEN');
  });
  it('App uninstalled: left out; detach answers FORBIDDEN; reinstalling lists it again and detach removes it', async () => {
    await db.app.update({ where: { id: writer.id }, data: { uninstalledAt: new Date() } });
    expect(await listed()).toBe(0);
    expect(codeOf(await detachByHandle(dana, guide.id, handleOfWriter()))).toBe('FORBIDDEN');
    await db.app.update({ where: { id: writer.id }, data: { uninstalledAt: null } });
    expect(await listed()).toBe(1);
    expect((await detachByHandle(dana, guide.id, handleOfWriter())).body.data.detachMemoryFromApp).toBe(true);
  });
  it('App organization deleted: left out; detach answers FORBIDDEN', async () => {
    await db.organization.update({ where: { id: globex.id }, data: { deletedAt: new Date() } });
    expect(await listed()).toBe(0);
    expect(codeOf(await detachByHandle(dana, guide.id, handleOfWriter()))).toBe('FORBIDDEN');
  });
  it('App owner deleted: left out; detach answers FORBIDDEN', async () => {
    const ursula = await person('ursula');
    const mine = await db.app.create({ data: { id: generateId(), ownerUserId: ursula, name: `u-${sfx()}`, urn: `ursula-${sfx()}:app` } as never });
    await link(mine.id, guide.id, ursula);
    expect(await listed()).toBe(2);
    await db.user.update({ where: { id: ursula }, data: { deletedAt: new Date() } });
    expect(await listed()).toBe(1);
    expect(codeOf(await detachByHandle(dana, guide.id, mintAppLinkHandle(guide.id, mine.id)))).toBe('FORBIDDEN');
  });
  it('the list and detach import the predicate from one module', async () => {
    const { readFileSync } = await import('node:fs');
    const dir = new URL('.', import.meta.url);
    const read = (f: string) => readFileSync(new URL(f, dir), 'utf8');
    expect(read('resolvers.memoryAppLinks.ts')).toContain('appLinkDetachable.js');
    expect(read('resolvers.mutation.appMemory.ts')).toContain('appLinkDetachable.js');
  });
});

describe('#6959 5: paging as built', () => {
  it('a limit over 200 gives 200; a negative limit gives the count only; a negative offset starts at 0', async () => {
    await manyLinks(205, (i) => new Date(Date.UTC(2026, 11, 5, 0, 0, i)));
    const big = (await list(dana, guide.id, { limit: 5000 })).body.data.memory.appLinksPage;
    expect(big.total).toBe(205);
    expect(big.items).toHaveLength(200);
    expect((await list(dana, guide.id, { limit: -3 })).body.data.memory.appLinksPage).toEqual({ total: 205, items: [] });
    const neg = (await list(dana, guide.id, { limit: 5, offset: -7 })).body.data.memory.appLinksPage;
    const zero = (await list(dana, guide.id, { limit: 5, offset: 0 })).body.data.memory.appLinksPage;
    expect(neg.items.map((i: any) => i.linkHandle)).toEqual(zero.items.map((i: any) => i.linkHandle));
    expect(neg.items).toHaveLength(5);
  });
});

describe('#6959 6: signed out on a PUBLIC memory', () => {
  it('is UNAUTHENTICATED, not null; a signed-in reader who may not list gets null with no error', async () => {
    const pub = await knowledge(acme, 'pub', { visibility: 'PUBLIC' });
    await link(tutor.id, pub.id, ann);
    const out = await list(null, pub.id);
    expect(codeOf(out)).toBe('UNAUTHENTICATED');
    expect(out.body.data?.memory?.appLinksPage ?? null).toBeNull();
    const reader = await list(rita, pub.id);
    expect(reader.body.errors).toBeUndefined();
    expect(reader.body.data.memory.appLinksPage).toBeNull();
  });
});

describe('#6959 7: a mixed page', () => {
  it('the unnamed row has no App and no attacher, and nothing of either appears anywhere in the response', async () => {
    await link(tutor.id, guide.id, ann, new Date('2026-12-01T00:00:00Z'));
    await link(writer.id, guide.id, gus, new Date('2026-12-02T00:00:00Z'));
    const r = await list(dana, guide.id);
    const [named, unnamed] = r.body.data.memory.appLinksPage.items;
    expect(named.app.id).toBe(tutor.id);
    expect(unnamed).toMatchObject({ app: null, attachedById: null, attachedByHandle: null });
    const gusHandle = (await db.user.findUniqueOrThrow({ where: { id: gus } })).handle!;
    for (const s of [writer.id, writer.urn, writer.name, globex.id, globex.urn, globex.name, gus, gusHandle]) {
      expect(r.text.includes(s), `the response names ${s}`).toBe(false);
    }
  });
});
