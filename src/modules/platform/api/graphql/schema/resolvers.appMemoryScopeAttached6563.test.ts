/**
 * #6563 (cor:dmo:050:17, Decided D-2026-11-26-005 and QLI=A, Holger 2026-12-15): a memory attached to an App is one more
 * source of its scope, kind ATTACHED, listed (and its nodes read) only for a caller who reads that memory in their own
 * right. `appMemoryScope` and `appNodes` share `resolveAppNodeScope`, so the listing and the node read are one set.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveAppNodeScope } from './resolvers.appMemoryScope.js';
import { judgeAppLinks, readsInOwnRight } from '../../../lib/appMemoryLinks.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';

const Q = resolvers.Query as any;
type Row = { memoryId: string; sources: Array<{ kind: string; agentId: string | null }> };

let org: { id: string; urn: string };
let app: { id: string };
let alice: string; // org READER and App member: reads the org's knowledge memories
let bob: string; // App member with no org role: reads none of them
let stranger: string; // neither
let agentId: string;
const mem: Record<string, string> = {};

const asUser = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] } as Context);
const keyCtx = (): Context => ({ db, appId: app.id, roles: [], clientId: `app:${app.id}` } as unknown as AuthContext as Context);
const page = async (c: Context, extra: Record<string, unknown> = {}) =>
  Q.appMemoryScope({}, { appRef: app.id, limit: 200, ...extra }, c) as Promise<{ items: Row[]; total: number }>;
const keyOf = (id: string) => Object.entries(mem).find(([, v]) => v === id)?.[0] ?? id;
const keys = async (c: Context) => (await page(c)).items.map((r) => keyOf(r.memoryId)).sort();
const nodeMemories = async (c: Context) =>
  [...new Set<string>((await Q.appNodes({}, { appRef: app.id }, c)).map((x: { memoryId: string }) => keyOf(x.memoryId)))].sort();
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: any) => String(e?.extensions?.code ?? e?.message));

async function knowledge(key: string, extra: Record<string, unknown> = {}) {
  mem[key] = (await db.memory.create({
    data: { id: generateId(), name: key, urn: `${org.urn}:${key.toLowerCase()}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, ...extra } as never,
  })).id;
  await db.node.create({ data: { memoryId: mem[key]!, loc: `notes:${key.toLowerCase()}`, name: key, content: key } });
  return mem[key]!;
}
const attach = (memoryKey: string, by: string) => db.appMemoryLink.create({ data: { appId: app.id, memoryId: mem[memoryKey]!, attachedBy: by } });

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'Att', urn: `att6563-${n}.example` }, select: { id: true, urn: true } });
  const person = async (h: string) => (await db.user.create({ data: { handle: `${h}-${n}`, roles: ['READER'] } })).id;
  [alice, bob, stranger] = [await person('alice'), await person('bob'), await person('stranger')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: alice, role: 'READER' } });
  app = await db.app.create({ data: { name: 'Main', urn: `${org.urn}:main`, organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: alice, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: bob, role: 'member' } });
  const sys = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'sys', urn: `${org.urn}:sys` } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'A', urn: `${org.urn}:a`, visibility: 'ORGANIZATION', systemMemoryId: sys.id } })).id;
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  await knowledge('K');
});

describe('#6563 an attached memory is in the App scope for a caller who reads it', () => {
  it('1: lists it once, marked ATTACHED, for the reader who attached it', async () => {
    await attach('K', alice);
    const rows = (await page(asUser(alice))).items.filter((r) => r.memoryId === mem.K);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sources).toEqual([{ kind: 'ATTACHED', agentId: null }]);
  });

  it('1b: one row with one ATTACHED source when two people attached it', async () => {
    const carol = (await db.user.create({ data: { handle: `carol-${generateId().slice(-6)}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: carol, role: 'READER' } });
    await attach('K', alice); await attach('K', carol);
    const rows = (await page(asUser(alice))).items.filter((r) => r.memoryId === mem.K);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sources).toEqual([{ kind: 'ATTACHED', agentId: null }]);
  });

  it('2: the row is gone after detach', async () => {
    await attach('K', alice);
    await db.appMemoryLink.deleteMany({ where: { appId: app.id, memoryId: mem.K! } });
    expect(await keys(asUser(alice))).not.toContain('K');
  });

  it('3: a participant who cannot read it gets no row and it is not in total', async () => {
    await attach('K', alice);
    const before = (await page(asUser(bob))).total;
    expect(await keys(asUser(bob))).not.toContain('K');
    expect(before).toBe((await page(asUser(bob))).items.length);
    expect((await page(asUser(alice))).total).toBe(before + 1);
  });

  it('4: the node read follows the listing: its nodes for the reader, none for the other', async () => {
    await attach('K', alice);
    expect(await nodeMemories(asUser(alice))).toContain('K');
    expect(await nodeMemories(asUser(bob))).not.toContain('K');
  });

  it('5: a pure App key is refused by both reads, so it gets neither the row nor the nodes', async () => {
    await attach('K', alice);
    expect(await refusal(page(keyCtx()))).toBe('FORBIDDEN');
    expect(await refusal(Q.appNodes({}, { appRef: app.id }, keyCtx()))).toBe('FORBIDDEN');
  });

  it('5b: an admitted caller with no user (a platform admin) reads nothing in their own right: the scope has no attached row', async () => {
    await attach('K', alice);
    const adminNoUser = { db, roles: ['ADMIN'] } as unknown as Context;
    // Must resolve (not throw): a throw here would let a failing guard hide behind an error.
    const scope = await resolveAppNodeScope(adminNoUser, app.id);
    expect(scope).not.toBeNull();
    expect(scope!.sources.has(mem.K!)).toBe(false);
    // (The listing page is not asserted here: its per-row viewerCanWrite throws Unauthenticated for any userless
    // caller on main, with or without an attached row, which is outside #6563.)
    // And the node read, which admits this caller, answers successfully without K's nodes.
    const nodes = await Q.appNodes({}, { appRef: app.id }, adminNoUser) as Array<{ memoryId: string }>;
    expect(nodes.map((x) => keyOf(x.memoryId))).not.toContain('K');
  });

  it('6: attached to the App and to an installed Agent is one row with both sources', async () => {
    await attach('K', alice);
    await db.agentMemoryItem.create({ data: { agentId, memoryId: mem.K! } });
    const rows = (await page(asUser(alice))).items.filter((r) => r.memoryId === mem.K);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sources.map((s) => s.kind)).toEqual(['AGENT_LINK', 'ATTACHED']);
  });

  it('6b: Alice\'s own personal memory made in another App is listed, with its nodes, in her own App she attached it to', async () => {
    const other = await db.app.create({ data: { name: 'Other', urn: `${org.urn}:other`, organizationId: org.id } });
    const mine = await db.app.create({ data: { name: 'Mine', urn: `alice-${generateId().slice(-6)}:mine`, ownerUserId: alice } });
    const p = await db.memory.create({
      data: { id: generateId(), name: 'P', urn: `${org.urn}:p`, class: 'personal', userId: alice, ownerUserId: alice,
        appId: other.id, userMemoryOfAgentId: agentId } as never,
    });
    await db.node.create({ data: { memoryId: p.id, loc: 'notes:p', name: 'P', content: 'P' } });
    await db.appMemoryLink.create({ data: { appId: mine.id, memoryId: p.id, attachedBy: alice } });
    const rows = (await Q.appMemoryScope({}, { appRef: mine.id, limit: 200 }, asUser(alice)) as { items: Row[] }).items;
    expect(rows.map((r) => r.memoryId)).toContain(p.id);
    const nodes = await Q.appNodes({}, { appRef: mine.id }, asUser(alice)) as Array<{ memoryId: string }>;
    expect(nodes.map((x) => x.memoryId)).toContain(p.id);
  });

  describe('F1/F2 (Lucas, #6836)', () => {
    let other: { id: string };
    const scopeOf = async (appRef: string, c: Context) => (await Q.appMemoryScope({}, { appRef, limit: 200 }, c) as { items: Row[]; total: number });
    beforeEach(async () => {
      other = await db.app.create({ data: { name: 'Other', urn: `${org.urn}:other`, organizationId: org.id } });
      await db.appMember.create({ data: { appId: other.id, userId: alice, role: 'member' } });
    });

    it('6c: another App\'s class app memory stays out even when attached', async () => {
      // Alice owns the other App and its app memory, so she reads it in her own right: only the class limit keeps it out.
      const hers = await db.app.create({ data: { name: 'Hers', urn: `alice-${generateId().slice(-6)}:hers`, ownerUserId: alice } });
      const m = await db.memory.create({
        data: { id: generateId(), name: 'AM', urn: `alice-${generateId().slice(-6)}:am`, class: 'app', ownerUserId: alice, appId: hers.id } as never,
      });
      await db.appMemoryLink.create({ data: { appId: app.id, memoryId: m.id, attachedBy: alice } });
      // #6941 (BLIND F2 on #6836): the positive control. The link is active as the scope judges it and Alice reads the
      // memory in her own right, so neither an inactive link nor a missing read is what keeps it out: the class limit is.
      expect((await judgeAppLinks(db, app.id, { onlyMemoryIds: [m.id], forScope: true })).map((j) => j.active)).toEqual([true]);
      expect(await readsInOwnRight(db, alice, [], m.id)).toBe(true);
      expect((await scopeOf(app.id, asUser(alice))).items.map((r) => r.memoryId)).not.toContain(m.id);
    });

    it('6d: an attached memory anchored in another App has ATTACHED as its only source, though an installed Agent links it', async () => {
      const mine = await db.app.create({ data: { name: 'Mine', urn: `alice-${generateId().slice(-6)}:mine`, ownerUserId: alice } });
      await db.appAgent.create({ data: { appId: mine.id, agentId } });
      const p = await db.memory.create({
        data: { id: generateId(), name: 'P', urn: `${org.urn}:pl`, class: 'personal', userId: alice, ownerUserId: alice, appId: other.id, userMemoryOfAgentId: agentId } as never,
      });
      await db.appMemoryLink.create({ data: { appId: mine.id, memoryId: p.id, attachedBy: alice } });
      await db.agentMemoryItem.create({ data: { agentId, memoryId: p.id } });
      const rows = (await scopeOf(mine.id, asUser(alice))).items.filter((r) => r.memoryId === p.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.sources).toEqual([{ kind: 'ATTACHED', agentId: null }]);
      // Detached: the Agent link to another App's memory stays dropped, as before.
      await db.appMemoryLink.deleteMany({ where: { appId: mine.id, memoryId: p.id } });
      expect((await scopeOf(mine.id, asUser(alice))).items.map((r) => r.memoryId)).not.toContain(p.id);
    });

    it('6e: a person\'s own knowledge memory is listed in an organization\'s App and in their own App; a non-reader sees nothing', async () => {
      const own = await db.memory.create({
        data: { id: generateId(), name: 'OK', urn: `alice-${generateId().slice(-6)}:ok`, class: 'knowledge', visibility: 'ORGANIZATION', ownerUserId: alice } as never,
      });
      await db.node.create({ data: { memoryId: own.id, loc: 'notes:ok', name: 'OK', content: 'OK' } });
      const mine = await db.app.create({ data: { name: 'Mine', urn: `alice-${generateId().slice(-6)}:mine`, ownerUserId: alice } });
      const bobBefore = (await scopeOf(app.id, asUser(bob))).total;
      await db.appMemoryLink.create({ data: { appId: app.id, memoryId: own.id, attachedBy: alice } });
      await db.appMemoryLink.create({ data: { appId: mine.id, memoryId: own.id, attachedBy: alice } });
      for (const a of [app.id, mine.id]) {
        expect((await scopeOf(a, asUser(alice))).items.map((r) => r.memoryId)).toContain(own.id);
        const nodes = await Q.appNodes({}, { appRef: a }, asUser(alice)) as Array<{ memoryId: string }>;
        expect(nodes.map((x) => x.memoryId)).toContain(own.id);
      }
      // Bob is an App member who does not read it: no row, no count, no nodes.
      const bobs = await scopeOf(app.id, asUser(bob));
      expect(bobs.items.map((r) => r.memoryId)).not.toContain(own.id);
      // #6941 (BLIND F3 on #6836): Bob against himself, before and after the attach (S8: his total does not count it).
      expect(bobs.total).toBe(bobBefore);
      expect(((await Q.appNodes({}, { appRef: app.id }, asUser(bob))) as Array<{ memoryId: string }>).map((x) => x.memoryId)).not.toContain(own.id);
      // `active` on the attachment list is unchanged by this: #5345 still reads inactive there.
      const judged = await judgeAppLinks(db, app.id, { onlyMemoryIds: [own.id] });
      expect(judged.map((j) => j.active)).toEqual([false]);
    });

    it('6f: (Proposed in cor:dmo:050:17, not ruled) Alice\'s own personal or private memory attached to an organization\'s App stays out of its scope', async () => {
      // #6941 (SEC F1 at 3156ca14, LOCAL F6 on #6836): `forScope` skips only the #5345 clause, never the personal/private
      // one. This pins today's behaviour, which cor:dmo:050:17 holds as Proposed: a later ruling may change it, and then
      // this test changes with it; that is not a regression.
      for (const cls of ['personal', 'private'] as const) {
        const before = (await scopeOf(app.id, asUser(alice))).total;
        const p = await db.memory.create({
          data: { id: generateId(), name: cls, urn: `alice-${generateId().slice(-6)}:${cls}`, class: cls, userId: alice, ownerUserId: alice } as never,
        });
        await db.node.create({ data: { memoryId: p.id, loc: `notes:${cls}`, name: cls, content: cls } });
        await db.appMemoryLink.create({ data: { appId: app.id, memoryId: p.id, attachedBy: alice } });
        // She reads it in her own right, so only the personal/private clause keeps it out.
        expect(await readsInOwnRight(db, alice, [], p.id)).toBe(true);
        expect((await judgeAppLinks(db, app.id, { onlyMemoryIds: [p.id], forScope: true })).map((j) => j.active)).toEqual([false]);
        const scope = await scopeOf(app.id, asUser(alice));
        expect(scope.items.map((r) => r.memoryId)).not.toContain(p.id);
        expect(scope.total).toBe(before);
        expect(((await Q.appNodes({}, { appRef: app.id }, asUser(alice))) as Array<{ memoryId: string }>).map((x) => x.memoryId)).not.toContain(p.id);
      }
    });

    it('6g: a memory anchored in another App, attached here: the reader gets its row, a count and its nodes; a participant who cannot read it gets none of the three', async () => {
      // #6941 (LOCAL F7 on #6836): the F1 pins (6b) with `total`, and the non-reader the F1 ruling asked for. Alice's
      // personal memory, made in the other App, attached to her own App; Bob is a participant of her App and never reads it.
      const mine = await db.app.create({ data: { name: 'Mine', urn: `alice-${generateId().slice(-6)}:mine`, ownerUserId: alice } });
      await db.appMember.create({ data: { appId: mine.id, userId: bob, role: 'member' } });
      const am = await db.memory.create({
        data: { id: generateId(), name: 'PA', urn: `${org.urn}:pa`, class: 'personal', userId: alice, ownerUserId: alice,
          appId: other.id, userMemoryOfAgentId: agentId } as never,
      });
      await db.node.create({ data: { memoryId: am.id, loc: 'notes:pa', name: 'PA', content: 'PA' } });
      expect(await readsInOwnRight(db, alice, [], am.id)).toBe(true);
      expect(await readsInOwnRight(db, bob, [], am.id)).toBe(false);
      const [aliceBefore, bobBefore] = [(await scopeOf(mine.id, asUser(alice))).total, (await scopeOf(mine.id, asUser(bob))).total];
      await db.appMemoryLink.create({ data: { appId: mine.id, memoryId: am.id, attachedBy: alice } });
      const nodesOf = async (u: string) => ((await Q.appNodes({}, { appRef: mine.id }, asUser(u))) as Array<{ memoryId: string }>).map((x) => x.memoryId);

      const alices = await scopeOf(mine.id, asUser(alice));
      expect(alices.items.filter((r) => r.memoryId === am.id).map((r) => r.sources)).toEqual([[{ kind: 'ATTACHED', agentId: null }]]);
      expect(alices.total).toBe(aliceBefore + 1);
      expect(await nodesOf(alice)).toContain(am.id);

      const bobs = await scopeOf(mine.id, asUser(bob));
      expect(bobs.items.map((r) => r.memoryId)).not.toContain(am.id);
      expect(bobs.total).toBe(bobBefore);
      expect(await nodesOf(bob)).not.toContain(am.id);
    });
  });

  it('7: a caller appNodes refuses is refused the same way by appMemoryScope', async () => {
    await attach('K', alice);
    const a = await refusal(Q.appNodes({}, { appRef: app.id }, asUser(stranger)));
    const b = await refusal(page(asUser(stranger)));
    expect(a).not.toBeNull();
    expect(b).toBe(a);
  });

  it('8: attached rows count in total, order by URN and page like any other', async () => {
    for (const k of ['Kb', 'Ka', 'Kc']) { await knowledge(k); await attach(k, alice); }
    const all = await page(asUser(alice));
    expect(all.total).toBe(4); // the installed Agent's system memory, plus the three attached
    const urns = (await db.memory.findMany({ where: { id: { in: all.items.map((r) => r.memoryId) } }, select: { id: true, urn: true } }));
    const byId = new Map(urns.map((u) => [u.id, u.urn]));
    const order = all.items.map((r) => byId.get(r.memoryId)!);
    expect(order).toEqual([...order].sort());
    const p2 = await page(asUser(alice), { limit: 2, offset: 3 });
    expect(p2.total).toBe(4);
    expect(p2.items).toHaveLength(1);
  });

  it('an inactive attachment (its attacher cannot read it now) is not in scope', async () => {
    await attach('K', bob); // Bob never read K: the link is not active
    expect(await keys(asUser(alice))).not.toContain('K');
    expect(await nodeMemories(asUser(alice))).not.toContain('K');
  });

  it('a system memory is never listed through an attachment', async () => {
    await db.appMemoryLink.create({ data: { appId: app.id, memoryId: (await db.agent.findUniqueOrThrow({ where: { id: agentId } })).systemMemoryId!, attachedBy: alice } });
    const rows = (await page(asUser(alice))).items.filter((r) => r.sources.some((s) => s.kind === 'ATTACHED'));
    expect(rows).toEqual([]);
  });
});
