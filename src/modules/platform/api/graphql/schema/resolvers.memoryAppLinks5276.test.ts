/**
 * #5276 (cor:dmo:060:22, QKA = B, Holger 2026-12-15; paging cor:api:120:02): the memory side of attach. The memory's owner and,
 * for a shared memory, an administrator of its organization list the memory's App links (`Memory.appLinksPage`), one row per
 * link. An App is named only when the viewer may see it (`canReadApp`, per row, at read time); any other row carries `app: null`
 * and nothing of the App, and is still detachable through the row's opaque `linkHandle` (`detachMemoryFromApp(linkHandle:)`).
 *
 * Fixture (the issue's): Acme's knowledge memory `guide`, attached to Acme's App `tutor` by Ann and to Globex's App `writer` by
 * Gus. Dana is an Acme ADMIN and not in `writer`. GraphQL over real HTTP for the reads and the detach, so the raw response body
 * can be searched for anything of `writer`; the principal refusals (App key, run, worker session, impersonation) are judged on
 * the resolver with those contexts, as #5185's detach pins do.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { signJwt } from '../../../../auth/auth/jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let server: Server;
let base: string;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

type Org = { id: string; urn: string; name: string };
type App = { id: string; urn: string; name: string };
let acme: Org;
let globex: Org;
let ann: string; // Acme member, attaches guide to tutor
let gus: string; // Globex member (and an Acme reader, so his link is active), attaches guide to writer
let dana: string; // Acme ADMIN, not in writer
let rita: string; // Acme READER: reads guide, neither its owner nor an Acme admin
let olga: string; // outsider: cannot read guide
let tutor: App;
let writer: App;
let guide: { id: string; urn: string };
let style: { id: string; urn: string };
const tokens = new Map<string, string>();
const handleOf = new Map<string, string>();

const sfx = () => generateId().slice(-8);
async function person(name: string): Promise<string> {
  const u = await db.user.create({ data: { id: generateId(), handle: `${name}-${sfx()}`, roles: ['READER'] } });
  tokens.set(u.id, await signJwt({ sub: u.id, roles: ['READER'] }));
  handleOf.set(u.id, u.handle!);
  return u.id;
}
async function ask(userId: string, query: string, variables: Record<string, unknown> = {}) {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.get(userId)}` },
    body: JSON.stringify({ query, variables }),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> } };
}
const LIST = `query($ref: ID!, $limit: Int, $offset: Int) { memory(ref: $ref) { id appLinksPage(limit: $limit, offset: $offset) {
  total items { linkHandle app { id urn name } attachedById attachedByHandle createdAt active } } } }`;
const list = (userId: string, ref: string, page: { limit?: number; offset?: number } = {}) => ask(userId, LIST, { ref, ...page });
const DETACH_BY_HANDLE = 'mutation($m: ID!, $h: String) { detachMemoryFromApp(memoryRef: $m, linkHandle: $h) }';
const detachByHandle = (userId: string, memoryRef: string, linkHandle: string) => ask(userId, DETACH_BY_HANDLE, { m: memoryRef, h: linkHandle });
const codeOf = (r: { body: { errors?: Array<{ extensions?: { code?: string } }> } }) => r.body.errors?.[0]?.extensions?.code;
const links = (memoryId: string, appId?: string) => db.appMemoryLink.findMany({ where: { memoryId, ...(appId ? { appId } : {}) } });

async function org(name: string): Promise<Org> {
  const { org: o } = await createDbOrgAndGraph(db, { orgName: `${name}-${sfx()}`, graphName: 'base' });
  return { id: o.id, urn: o.urn, name: o.name };
}
async function app(owner: Org, name: string): Promise<App> {
  const n = `${name}-${sfx()}`;
  return db.app.create({ data: { id: generateId(), organizationId: owner.id, name: n, urn: `${owner.urn}:${n}` } as never, select: { id: true, urn: true, name: true } });
}
async function knowledge(owner: Org, name: string, data: Record<string, unknown> = {}) {
  return db.memory.create({
    data: { id: generateId(), name, urn: `${owner.urn}:${name}-${sfx()}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: owner.id, ...data } as never,
    select: { id: true, urn: true },
  });
}
const member = (o: Org, userId: string, role: 'READER' | 'ADMIN' | 'OWNER') => db.orgMember.create({ data: { organizationId: o.id, userId, role } });
const link = (appId: string, memoryId: string, attachedBy: string, createdAt?: Date) =>
  db.appMemoryLink.create({ data: { appId, memoryId, attachedBy, ...(createdAt ? { createdAt } : {}) } });

beforeEach(async () => {
  await cleanDb(db);
  tokens.clear();
  handleOf.clear();
  acme = await org('acme');
  globex = await org('globex');
  [ann, gus, dana, rita, olga] = [await person('ann'), await person('gus'), await person('dana'), await person('rita'), await person('olga')];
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
  style = await knowledge(acme, 'style');
  await link(tutor.id, guide.id, ann, new Date('2026-12-01T00:00:00Z'));
  await link(writer.id, guide.id, gus, new Date('2026-12-02T00:00:00Z'));
  await link(writer.id, style.id, gus, new Date('2026-12-02T00:00:00Z'));
});

describe('#5276 1: the owner and the org admin list the links; an App is named only when the viewer may see it (QKA = B)', () => {
  it('Dana gets two rows: tutor named with its attacher, writer withheld with a handle, and the raw body carries nothing of writer', async () => {
    const r = await list(dana, guide.id);
    expect(r.body.errors).toBeUndefined();
    const page = r.body.data.memory.appLinksPage;
    expect(page.total).toBe(2);
    const [first, second] = page.items;
    expect(first).toMatchObject({ app: { id: tutor.id, urn: `hrn:app:${tutor.urn}`, name: tutor.name }, attachedById: ann, attachedByHandle: handleOf.get(ann), active: true });
    expect(first.createdAt).toBe('2026-12-01T00:00:00.000Z');
    expect(second).toMatchObject({ app: null, attachedById: null, attachedByHandle: null, active: true });
    expect(second.createdAt).toBe('2026-12-02T00:00:00.000Z');
    for (const row of page.items) expect(typeof row.linkHandle === 'string' && row.linkHandle.length > 0).toBe(true);
    expect(first.linkHandle).not.toBe(second.linkHandle);
    for (const secret of [writer.id, writer.urn, writer.name, globex.id, globex.urn, globex.name, gus, handleOf.get(gus)!]) {
      expect(r.text.includes(secret), `the raw body names ${secret}`).toBe(false);
    }
  });

  it('the memory\'s owning user lists it too (a user-owned knowledge memory)', async () => {
    const own = await db.memory.create({
      data: { id: generateId(), name: 'own', urn: `ann-${sfx()}:own`, class: 'knowledge', ownerUserId: ann, organizationId: null, visibility: null } as never,
    });
    await link(tutor.id, own.id, ann);
    const r = await list(ann, own.id);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.memory.appLinksPage).toMatchObject({ total: 1, items: [{ app: { id: tutor.id } }] });
  });

  it('an Acme OWNER lists like an ADMIN', async () => {
    const otis = await person('otis');
    await member(acme, otis, 'OWNER');
    expect((await list(otis, guide.id)).body.data.memory.appLinksPage.total).toBe(2);
  });

  // #6937 WORKER2 F1: the list shows only links detach can reach. Detach's anchors refuse an uninstalled App, a deleted organization
  // of the App and a deleted owning user of the App, so those links are left out (they grant nothing); a reinstall lists them again.
  it('links detach cannot reach are not listed: uninstalled App, deleted App organization, deleted App owner', async () => {
    const rows = async () => (await list(dana, guide.id)).body.data.memory.appLinksPage;
    await db.app.update({ where: { id: writer.id }, data: { uninstalledAt: new Date() } });
    expect(await rows()).toMatchObject({ total: 1, items: [{ app: { id: tutor.id } }] });
    expect((await list(dana, guide.id, { limit: 0 })).body.data.memory.appLinksPage.total).toBe(1);
    await db.app.update({ where: { id: writer.id }, data: { uninstalledAt: null } });
    const back = (await rows()).items.find((i: any) => i.app === null);
    expect((await detachByHandle(dana, guide.id, back.linkHandle)).body.data.detachMemoryFromApp).toBe(true);
    expect(await links(guide.id, writer.id)).toEqual([]);

    await link(writer.id, guide.id, gus);
    await db.organization.update({ where: { id: globex.id }, data: { deletedAt: new Date() } });
    expect((await rows()).total).toBe(1);
    await db.organization.update({ where: { id: globex.id }, data: { deletedAt: null } });

    const ursula = await person('ursula');
    await member(acme, ursula, 'READER');
    const mine = await db.app.create({ data: { id: generateId(), ownerUserId: ursula, name: `u-${sfx()}`, urn: `ursula-${sfx()}:app` } as never });
    await link(mine.id, guide.id, ursula);
    expect((await rows()).total).toBe(3);
    await db.user.update({ where: { id: ursula }, data: { deletedAt: new Date() } });
    expect((await rows()).total).toBe(2);
  });

  it('every listed row detaches by its handle (the list shows only what detach can reach)', async () => {
    const items = (await list(dana, guide.id)).body.data.memory.appLinksPage.items;
    for (const row of items) expect((await detachByHandle(dana, guide.id, row.linkHandle)).body.data.detachMemoryFromApp).toBe(true);
    expect(await links(guide.id)).toEqual([]);
  });

  it('links to a soft-deleted App are not listed', async () => {
    await db.app.update({ where: { id: writer.id }, data: { deletedAt: new Date() } });
    const page = (await list(dana, guide.id)).body.data.memory.appLinksPage;
    expect(page).toMatchObject({ total: 1, items: [{ app: { id: tutor.id } }] });
  });
});

describe('#5276 2: detach the withheld App by its handle', () => {
  it('removes every link of guide in writer, keeps tutor, and writer\'s own list no longer shows guide', async () => {
    // A second link of guide in writer, by another attacher: both go.
    const gwen = await person('gwen');
    await member(acme, gwen, 'READER');
    await link(writer.id, guide.id, gwen, new Date('2026-12-03T00:00:00Z'));
    const items = (await list(dana, guide.id)).body.data.memory.appLinksPage.items;
    const withheld = items.filter((i: any) => i.app === null);
    expect(withheld).toHaveLength(2);
    expect(withheld[0].linkHandle).toBe(withheld[1].linkHandle); // one App, one handle within the memory
    const r = await detachByHandle(dana, guide.id, withheld[0].linkHandle);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.detachMemoryFromApp).toBe(true);
    expect(await links(guide.id, writer.id)).toEqual([]);
    expect(await links(guide.id, tutor.id)).toHaveLength(1);
    expect(await links(style.id, writer.id)).toHaveLength(1);
    const writerSide = await ask(gus, 'query($a: ID!) { app(ref: $a) { attachedMemories { memory { id } } } }', { a: writer.id });
    expect((writerSide.body.data.app.attachedMemories ?? []).map((m: any) => m.memory.id)).not.toContain(guide.id);
  });

  it('the owner detaches a named App by its handle too', async () => {
    const tutorRow = (await list(dana, guide.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app?.id === tutor.id);
    expect((await detachByHandle(dana, guide.id, tutorRow.linkHandle)).body.data.detachMemoryFromApp).toBe(true);
    expect(await links(guide.id, tutor.id)).toEqual([]);
  });
});

describe('#5276 3: handles are bound to one memory', () => {
  it('writer has different handles on guide and style; guide\'s handle against style is an unknown App and removes nothing', async () => {
    const onGuide = (await list(dana, guide.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app === null).linkHandle;
    const onStyle = (await list(dana, style.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app === null).linkHandle;
    expect(onGuide).not.toBe(onStyle);
    const r = await detachByHandle(dana, style.id, onGuide);
    expect(codeOf(r)).toBe('FORBIDDEN');
    expect(await links(style.id, writer.id)).toHaveLength(1);
    expect(await links(guide.id, writer.id)).toHaveLength(1);
  });
});

describe('#5276 4: forged, stale and malformed arguments', () => {
  it('a tampered handle is an unknown App: FORBIDDEN to a reader of the memory, MEMORY_NOT_FOUND to anyone else; nothing removed', async () => {
    const h: string = (await list(dana, guide.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app === null).linkHandle;
    const flip = (s: string, at: number) => s.slice(0, at) + (s[at] === 'A' ? 'B' : 'A') + s.slice(at + 1);
    for (const forged of [flip(h, 0), flip(h, h.length - 2), `${h}x`, h.slice(1), 'not-a-handle', '']) {
      expect(codeOf(await detachByHandle(dana, guide.id, forged)), forged).toBe('FORBIDDEN');
    }
    expect(codeOf(await detachByHandle(olga, guide.id, flip(h, 0)))).toBe('MEMORY_NOT_FOUND');
    expect(await links(guide.id)).toHaveLength(2);
  });

  it('a valid handle after its links are gone answers true and writes nothing', async () => {
    const h: string = (await list(dana, guide.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app === null).linkHandle;
    expect((await detachByHandle(dana, guide.id, h)).body.data.detachMemoryFromApp).toBe(true);
    const before = await db.appMemoryLink.findMany({ orderBy: [{ memoryId: 'asc' }, { appId: 'asc' }] });
    const again = await detachByHandle(dana, guide.id, h);
    expect(again.body.errors).toBeUndefined();
    expect(again.body.data.detachMemoryFromApp).toBe(true);
    expect(await db.appMemoryLink.findMany({ orderBy: [{ memoryId: 'asc' }, { appId: 'asc' }] })).toEqual(before);
  });

  it('both appRef and linkHandle, or neither, is BAD_USER_INPUT and removes nothing', async () => {
    const h: string = (await list(dana, guide.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app === null).linkHandle;
    const both = await ask(dana, 'mutation($m: ID!, $a: ID, $h: String) { detachMemoryFromApp(memoryRef: $m, appRef: $a, linkHandle: $h) }', { m: guide.id, a: tutor.id, h });
    expect(codeOf(both)).toBe('BAD_USER_INPUT');
    const neither = await ask(dana, 'mutation($m: ID!) { detachMemoryFromApp(memoryRef: $m) }', { m: guide.id });
    expect(codeOf(neither)).toBe('BAD_USER_INPUT');
    expect(await links(guide.id)).toHaveLength(2);
  });

  it('a handle that is valid for a hard-deleted App is an unknown App', async () => {
    const lone = await app(acme, 'lone');
    await link(lone.id, guide.id, ann);
    const h: string = (await list(dana, guide.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app?.id === lone.id).linkHandle;
    await db.appMemoryLink.deleteMany({ where: { appId: lone.id } });
    await db.app.delete({ where: { id: lone.id } });
    expect(codeOf(await detachByHandle(dana, guide.id, h))).toBe('FORBIDDEN');
    expect(codeOf(await detachByHandle(olga, guide.id, h))).toBe('MEMORY_NOT_FOUND');
  });
});

describe('#5276 5: who may not list', () => {
  it('a reader of guide who is neither its owner nor an Acme admin gets null, never the rows', async () => {
    const r = await list(rita, guide.id);
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.memory.id).toBe(guide.id);
    expect(r.body.data.memory.appLinksPage).toBeNull();
  });

  it('a caller who cannot read guide gets the unknown-memory answer', async () => {
    const r = await list(olga, guide.id);
    expect(r.body.data?.memory ?? null).toBeNull();
    expect(r.text.includes(writer.id)).toBe(false);
  });

  it('an Acme admin gets nothing on a personal or private memory anchored in Acme', async () => {
    for (const klass of ['personal', 'private'] as const) {
      const own = await db.memory.create({
        data: { id: generateId(), name: klass, urn: `${acme.urn}:${klass}-${sfx()}`, class: klass, userId: ann, organizationId: acme.id, visibility: null } as never,
      });
      await link(tutor.id, own.id, ann);
      const r = await list(dana, own.id);
      expect(r.body.data?.memory?.appLinksPage ?? null, klass).toBeNull();
      // Its owner lists it.
      expect((await list(ann, own.id)).body.data.memory.appLinksPage.total, klass).toBe(1);
      // Over HTTP the outer read already hides the memory from Dana; the field itself must refuse too, whoever hands it the object.
      const field = (resolvers as any).Memory.appLinksPage as (p: unknown, a: unknown, c: Context) => Promise<unknown>;
      expect(await field(own, {}, { workerCredential: null, db, userId: dana, roles: [] } as Context), klass).toBeNull();
    }
  });

  it('a soft-deleted memory answers null, even to its owner and an org admin (#6937 LOCAL F1)', async () => {
    const field = (resolvers as any).Memory.appLinksPage as (p: unknown, a: unknown, c: Context) => Promise<unknown>;
    const parent = await db.memory.findUniqueOrThrow({ where: { id: guide.id } });
    await db.memory.update({ where: { id: guide.id }, data: { deletedAt: new Date() } });
    expect(await field(parent, {}, { workerCredential: null, db, userId: dana, roles: [] } as Context)).toBeNull();
  });

  it('an App key, a run, a worker session and an impersonation are refused as for detach; a platform admin gets no bypass', async () => {
    const field = (resolvers as any).Memory.appLinksPage as (p: unknown, a: unknown, c: Context) => Promise<unknown>;
    const parent = await db.memory.findUniqueOrThrow({ where: { id: guide.id } });
    const as = (extra: Partial<Context>) => ({ db, userId: dana, roles: [], ...extra } as Context);
    const refused = async (c: Context) => field(parent, {}, c).then(() => null, (e: any) => e?.extensions?.code);
    // A pure App key carries no user: UNAUTHENTICATED first, as detach answers it.
    expect(await refused({ db, appId: tutor.id, appKeyId: generateId(), roles: [], clientId: `app:${tutor.id}` } as unknown as Context)).toBe('UNAUTHENTICATED');
    expect(await refused(as({ appKeyId: generateId(), appId: tutor.id } as Partial<Context>))).toBe('FORBIDDEN');
    expect(await refused(as({ appId: tutor.id, clientId: 'run:r1' } as Partial<Context>))).toBe('FORBIDDEN');
    expect(await refused(as({ sessionId: generateId() } as Partial<Context>))).toBe('FORBIDDEN');
    expect(await refused(as({ impersonation: { orgId: acme.id, adminUserId: generateId() } } as unknown as Partial<Context>))).toBe('FORBIDDEN');
    const admin = await db.user.create({ data: { id: generateId(), handle: `adm-${sfx()}`, roles: ['ADMIN'] } });
    expect(await field(parent, {}, { db, userId: admin.id, roles: ['ADMIN'] } as Context)).toBeNull();
  });
});

describe('#5276 6: a viewer who may see the App gets its name, judged per row at read time', () => {
  it('when Dana joins writer, its row names it; its attacher follows the roster rule', async () => {
    const before = (await list(dana, guide.id)).body.data.memory.appLinksPage.items[1];
    expect(before.app).toBeNull();
    await db.appMember.create({ data: { appId: writer.id, userId: dana, role: 'member' } });
    const after = (await list(dana, guide.id)).body.data.memory.appLinksPage.items[1];
    expect(after.app).toMatchObject({ id: writer.id });
    expect(after.linkHandle).toBe(before.linkHandle);
    // A plain member of an organization's App outside that organization does not see its roster (#5761), so the attacher stays withheld.
    expect(after.attachedById).toBeNull();
  });

  it('when writer becomes an Acme App, its row names it with its attacher', async () => {
    await db.app.update({ where: { id: writer.id }, data: { organizationId: acme.id } });
    const row = (await list(dana, guide.id)).body.data.memory.appLinksPage.items[1];
    expect(row).toMatchObject({ app: { id: writer.id }, attachedById: gus, attachedByHandle: handleOf.get(gus) });
  });
});

describe('#5276 7: inactive links', () => {
  it('a link whose attacher lost read is listed inactive and detachable by handle', async () => {
    await db.orgMember.updateMany({ where: { organizationId: acme.id, userId: gus }, data: { deletedAt: new Date() } });
    const row = (await list(dana, guide.id)).body.data.memory.appLinksPage.items.find((i: any) => i.app === null);
    expect(row.active).toBe(false);
    expect((await detachByHandle(dana, guide.id, row.linkHandle)).body.data.detachMemoryFromApp).toBe(true);
    expect(await links(guide.id, writer.id)).toEqual([]);
  });
});

describe('#5276 8: paging (cor:api:120:02)', () => {
  beforeEach(async () => {
    // 25 more Apps on guide, five of them sharing one createdAt, so the handle decides their order.
    const at = new Date('2026-12-05T00:00:00Z');
    for (let i = 0; i < 25; i++) {
      const a = await app(acme, `p${i}`);
      await link(a.id, guide.id, ann, i < 5 ? at : new Date(Date.UTC(2026, 11, 6, 0, i)));
    }
  });

  it('default 20, exact total, limit 0 is count only, cap 200, offset pages through a total order', async () => {
    const all = (await list(dana, guide.id, { limit: 200 })).body.data.memory.appLinksPage;
    expect(all.total).toBe(27);
    expect(all.items).toHaveLength(27);
    const key = (i: any) => `${i.createdAt}|${i.linkHandle}`;
    const keys = all.items.map(key);
    // #6959: the order is `createdAt`, then the App (in the database), no longer the handle: createdAt never decreases, and the
    // rows are still all distinct (the equal-createdAt order is pinned in resolvers.memoryAppLinks6959.test.ts).
    const times = all.items.map((i: any) => i.createdAt as string);
    expect(times).toEqual([...times].sort());
    expect(new Set(keys).size).toBe(27);
    const walked = [...(await list(dana, guide.id, { limit: 10 })).body.data.memory.appLinksPage.items, ...(await list(dana, guide.id, { limit: 10, offset: 10 })).body.data.memory.appLinksPage.items, ...(await list(dana, guide.id, { limit: 10, offset: 20 })).body.data.memory.appLinksPage.items];
    expect(walked.map(key)).toEqual(keys);
    const first = (await list(dana, guide.id)).body.data.memory.appLinksPage;
    expect(first).toMatchObject({ total: 27 });
    expect(first.items).toHaveLength(20);
    const second = (await list(dana, guide.id, { offset: 20 })).body.data.memory.appLinksPage;
    expect([...first.items, ...second.items].map(key)).toEqual(keys);
    expect((await list(dana, guide.id, { limit: 0 })).body.data.memory.appLinksPage).toEqual({ total: 27, items: [] });
    expect((await list(dana, guide.id, { limit: 5000 })).body.data.memory.appLinksPage.items).toHaveLength(27);
  });
});

describe('#5276 9: controls', () => {
  it('detach by appRef is unchanged', async () => {
    const r = await ask(dana, 'mutation($m: ID!, $a: ID!) { detachMemoryFromApp(memoryRef: $m, appRef: $a) }', { m: guide.id, a: writer.id });
    expect(r.body.data.detachMemoryFromApp).toBe(true);
    expect(await links(guide.id, writer.id)).toEqual([]);
  });
});
