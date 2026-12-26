/**
 * Global search finds a user by the fields the viewer may see (cor:acl:070:01, cor:acl:070:02), narrowed in the SQL, as the
 * `users` query is: a handle or a GitHub username by any substring, an email by its whole value (every viewer), a name for a
 * co-member and a platform admin. A page of at most 20 holds the users who matched on one of those fields.
 *
 * Self: as in the `users` query, the viewer finds their own NAME through the co-member arm (a live membership in an org they
 * share with themself); a viewer with no live membership finds themself by handle and GitHub username only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { globalSearch } from './index.js';
import { ALL_FIELDS, type SearchPrincipal } from './types.js';

let orgA: string;
let orgB: string;
let viewer: { id: string };
let admin: { id: string };

const mk = (data: { handle: string; name?: string; email?: string; githubUsername?: string }) =>
  db.user.create({ data: { id: generateId(), ...data } });
const join = (userId: string, organizationId: string, extra: { deletedAt?: Date } = {}) =>
  db.orgMember.create({ data: { organizationId, userId, role: 'CONTRIBUTOR', ...extra } });

const principalOf = (o: { id: string; orgs: string[]; admin?: boolean; impersonationOrgId?: string }): SearchPrincipal => ({
  viewerUserId: o.id,
  isPlatformAdmin: !!o.admin,
  accessibleMemoryIds: [],
  orgIds: o.admin ? null : o.orgs,
  viewerOrgIds: o.orgs,
  ...(o.impersonationOrgId ? { impersonationOrgId: o.impersonationOrgId } : {}),
});
const asViewer = (extra: { orgs?: string[]; impersonationOrgId?: string } = {}) =>
  principalOf({ id: viewer.id, orgs: extra.orgs ?? [orgA], impersonationOrgId: extra.impersonationOrgId });
const asAdmin = () => principalOf({ id: admin.id, orgs: [], admin: true });

const users = async (query: string, p: SearchPrincipal = asViewer()) =>
  (await globalSearch(db, { query, fields: [...ALL_FIELDS], entityTypes: ['user'], limit: 50 }, p)).hits;
const handlesInOrder = async (query: string, p?: SearchPrincipal) => {
  const hits = await users(query, p);
  const rows = await db.user.findMany({ where: { id: { in: hits.map((h) => h.id) } }, select: { id: true, handle: true } });
  const byId = new Map(rows.map((r) => [r.id, r.handle]));
  return hits.map((h) => byId.get(h.id));
};
const handles = async (query: string, p?: SearchPrincipal) => (await handlesInOrder(query, p)).sort();

beforeEach(async () => {
  await cleanDb(db);
  orgA = (await db.organization.create({ data: { id: generateId(), name: 'Org A', urn: 'ul-a.test' } })).id;
  orgB = (await db.organization.create({ data: { id: generateId(), name: 'Org B', urn: 'ul-b.test' } })).id;
  viewer = await mk({ handle: 'ul-viewer', name: 'Vera Viewer' });
  admin = await mk({ handle: 'ul-admin', name: 'Ada Admin' });
  await join(viewer.id, orgA);
});

describe('the user lookup matches the fields the viewer may see', () => {
  it('a handle and a GitHub username are found by any substring, by a stranger too', async () => {
    await mk({ handle: 'ul-stranger-handle', githubUsername: 'gh-ul-stranger', name: 'Hidden Name', email: 'hidden@ul.test' });
    expect(await handles('stranger-han')).toEqual(['ul-stranger-handle']);
    expect(await handles('ul-strang')).toEqual(['ul-stranger-handle']);
    expect(await handles('h-ul-stran')).toEqual(['ul-stranger-handle']);
    expect(await handles('GH-UL-STRANGER')).toEqual(['ul-stranger-handle']);
  });

  it('an email is found by its whole value, for a stranger, a co-member and an admin, and never by a part of it', async () => {
    const co = await mk({ handle: 'ul-co-e', name: 'Cora Co', email: 'cora@ul-mail.test' });
    await join(co.id, orgA);
    await mk({ handle: 'ul-str-e', name: 'Sam Str', email: 'sam@ul-mail.test' });
    for (const p of [asViewer(), asAdmin()]) {
      expect(await handles('cora@ul-mail.test', p)).toEqual(['ul-co-e']);
      expect(await handles('SAM@UL-MAIL.TEST', p)).toEqual(['ul-str-e']);
      expect(await handles('cora@ul-mail', p)).toEqual([]);
      expect(await handles('ul-mail.test', p)).toEqual([]);
      expect(await handles('sam@', p)).toEqual([]);
    }
  });

  it('a name is found for a co-member and for a platform admin, not for a stranger', async () => {
    const co = await mk({ handle: 'ul-co-n', name: 'Quentin Cohort' });
    await join(co.id, orgA);
    await mk({ handle: 'ul-str-n', name: 'Quentin Stranger' });
    expect(await handles('quentin')).toEqual(['ul-co-n']);
    expect(await handles('cohort')).toEqual(['ul-co-n']);
    expect(await handles('stranger')).toEqual([]);
    expect(await handles('quentin', asAdmin())).toEqual(['ul-co-n', 'ul-str-n']);
  });

  it('a membership that was removed no longer makes a co-member', async () => {
    const gone = await mk({ handle: 'ul-gone', name: 'Gwen Gone' });
    await join(gone.id, orgA, { deletedAt: new Date() });
    const inOtherOrg = await mk({ handle: 'ul-elsewhere', name: 'Gwen Elsewhere' });
    await join(inOtherOrg.id, orgB);
    expect(await handles('gwen')).toEqual([]);
  });

  it('under impersonation only the one shared org counts', async () => {
    await join(viewer.id, orgB);
    const viaA = await mk({ handle: 'ul-via-a', name: 'Ivy Alpha' });
    await join(viaA.id, orgA);
    const viaB = await mk({ handle: 'ul-via-b', name: 'Ivy Beta' });
    await join(viaB.id, orgB);
    expect(await handles('ivy', asViewer({ orgs: [orgA, orgB] }))).toEqual(['ul-via-a', 'ul-via-b']);
    expect(await handles('ivy', asViewer({ orgs: [orgB], impersonationOrgId: orgB }))).toEqual(['ul-via-b']);
  });

  it('self: the viewer finds their own name when they hold a live membership, and their handle always', async () => {
    expect(await handles('vera')).toEqual(['ul-viewer']);
    const loner = await mk({ handle: 'ul-loner', name: 'Lena Loner' });
    const p = principalOf({ id: loner.id, orgs: [] });
    expect(await handles('lena', p)).toEqual([]);
    expect(await handles('ul-lon', p)).toEqual(['ul-loner']);
  });

  it('a hit never carries a name or email the viewer may not see', async () => {
    await mk({ handle: 'ul-private', name: 'Pat Private', email: 'pat@ul-private.test', githubUsername: 'gh-pat' });
    const hit = (await users('ul-private'))[0]!;
    expect(hit.name).toBe('ul-private');
    expect(JSON.stringify(hit)).not.toMatch(/Pat Private|pat@ul-private/);
  });
});

describe('a page holds the users who matched on a field the viewer may use', () => {
  it('twenty-five more users whose name matches, but not for this viewer, leave the viewer\'s own matches on the page', async () => {
    // Their handles sort ahead of the others', so a page that admitted them would list them first.
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-crowd-${i}`, name: `Zinc Crowd ${i}`, email: `crowd${i}@ul.test` })));
    const co = await mk({ handle: 'ul-co-visible', name: 'Zinc Cohort' });
    await join(co.id, orgA);
    await mk({ handle: 'zinc-by-handle', name: 'Someone Else' });
    await mk({ handle: 'ul-gh-visible', githubUsername: 'zinc-gh-user' });
    expect(await handles('zinc')).toEqual(['ul-co-visible', 'ul-gh-visible', 'zinc-by-handle']);
  });

  it('the viewer\'s own name match stays on the page among twenty-five other name matches', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-mob-${i}`, name: `Plume Mob ${i}` })));
    const me = await mk({ handle: 'ul-me', name: 'Plume Me' });
    await join(me.id, orgA);
    expect(await handles('plume', principalOf({ id: me.id, orgs: [orgA] }))).toEqual(['ul-me']);
  });

  it('twenty-five users whose membership was removed do not change the page either', async () => {
    const removed = await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-gone-${i}`, name: `Flint Gone ${i}` })));
    await Promise.all(removed.map((u) => join(u.id, orgA, { deletedAt: new Date() })));
    const real = await mk({ handle: 'ul-flint-real', name: 'Flint Real' });
    await join(real.id, orgA);
    expect(await handles('flint')).toEqual(['ul-flint-real']);
  });

  it('nor do twenty-five users who share only an org the impersonated session may not look into', async () => {
    await join(viewer.id, orgB);
    const viaA = await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-viaa-${i}`, name: `Opal Alpha ${i}` })));
    await Promise.all(viaA.map((u) => join(u.id, orgA)));
    const viaB = await mk({ handle: 'ul-opal-beta', name: 'Opal Beta' });
    await join(viaB.id, orgB);
    expect(await handles('opal', asViewer({ orgs: [orgB], impersonationOrgId: orgB }))).toEqual(['ul-opal-beta']);
  });

  it('nor do twenty-five users whose email holds the term: an email matches only by its whole value', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-mail-${i}`, email: `crowd${i}@sleet.test` })));
    await mk({ handle: 'sleet-handle' });
    expect(await handles('sleet')).toEqual(['sleet-handle']);
  });

  it('the page is stable: more than twenty visible matches always give the same twenty', async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => mk({ handle: `ul-vis-${String(i).padStart(2, '0')}` })));
    const first = await handles('ul-vis-');
    expect(first).toHaveLength(20);
    expect(await handles('ul-vis-')).toEqual(first);
  });
});

describe('a term is a literal', () => {
  it('`%` and `_` in the term do not widen any arm', async () => {
    await mk({ handle: 'ul-lit-a', name: 'Lit Name', email: 'lit@ul.test' });
    expect(await handles('%')).toEqual([]);
    expect(await handles('lit@ul_test')).toEqual([]);
    expect(await handles('ul-lit_a')).toEqual([]);
  });

  it('the page is the first twenty by handle, in handle order, whatever the names sort like', async () => {
    // Names sort opposite to handles, so an order by name would pick and arrange a different twenty.
    await Promise.all(Array.from({ length: 25 }, (_, i) => {
      const n = String(i).padStart(2, '0');
      return mk({ handle: `ord-${n}`, name: `Name ${String(99 - i).padStart(2, '0')}` });
    }));
    expect(await handlesInOrder('ord-')).toEqual(Array.from({ length: 20 }, (_, i) => `ord-${String(i).padStart(2, '0')}`));
  });

  it('an email pattern with % or _ is a character: twenty-five addresses it would match as a pattern leave the viewer\'s match on the page', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-pat-${i}`, email: `pat${i}@pat-ul.test` })));
    await mk({ handle: 'ul-pat-visible', githubUsername: 'x%@pat-ul.test' });
    expect(await handles('%@pat-ul.test')).toEqual(['ul-pat-visible']);
    expect(await handles('pat_@pat-ul.test')).toEqual([]);
  });

  it('an address with _ and + is found by itself, in any case', async () => {
    await mk({ handle: 'ul-under', email: 'first_last+tag@ul-under.test' });
    expect(await handles('FIRST_LAST+TAG@ul-under.test')).toEqual(['ul-under']);
    expect(await handles('first_last+tag@ul-under.tes')).toEqual([]);
  });

  it('an exact handle is not cut off by twenty-five longer handles that sort before it', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `abob-${i}` })));
    await mk({ handle: 'bob' });
    expect((await handlesInOrder('bob'))[0]).toBe('bob');
  });

  it('an email hit by a stranger carries neither name nor email', async () => {
    await mk({ handle: 'ul-mailhit', name: 'Mia Mail', email: 'Mia.Mail@ul-hit.test' });
    const hits = await users('mia.mail@ul-hit.test');
    expect(await handles('mia.mail@ul-hit.test')).toEqual(['ul-mailhit']);
    expect(JSON.stringify(hits)).not.toMatch(/Mia Mail|Mia\.Mail@/);
  });

  it('a partial handle is found with the name field alone: the handle arm is a substring match of its own', async () => {
    await mk({ handle: 'ul-partial-handle', githubUsername: 'gh-partial-ul' });
    const find = async (q: string) => (await globalSearch(db, { query: q, fields: ['name'], entityTypes: ['user'], limit: 50 }, asViewer())).hits.length;
    expect(await find('partial-hand')).toBe(1);
    expect(await find('partial-ul')).toBe(1);
  });

  it('a search with no signed-in viewer finds no user', async () => {
    await mk({ handle: 'ul-nobody', name: 'Nobody Home' });
    const anon: SearchPrincipal = { ...asViewer(), viewerUserId: null };
    expect(await handles('ul-nobody', anon)).toEqual([]);
    expect(await handles('nobody', anon)).toEqual([]);
  });

  it('twenty-five users whose whole name is the term do not take the page from a stranger', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-whole-${i}`, name: 'Quill' })));
    await mk({ handle: 'ul-quill-visible', githubUsername: 'quill' });
    expect(await handles('quill')).toEqual(['ul-quill-visible']);
  });

  it('an exact match plus more than twenty substring matches answers at most twenty users', async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => mk({ handle: `caps-${String(i).padStart(2, '0')}-x` })));
    await mk({ handle: 'caps' });
    const found = await handlesInOrder('caps');
    expect(found.length).toBe(20);
    expect(found[0]).toBe('caps');
  });

  it('an exact GitHub username is not cut off by twenty-five longer ones that sort before it', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-gh-${i}`, githubUsername: `zed-${i}-long` })));
    await mk({ handle: 'zz-gh-exact', githubUsername: 'zed' });
    expect((await handlesInOrder('zed'))[0]).toBe('zz-gh-exact');
  });

  it('a whole email is not cut off by twenty-five handles that hold it and sort before it', async () => {
    const addr = 'hit@ul-exact.test';
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-${addr}-${i}` })));
    await mk({ handle: 'zz-mail-exact', email: addr });
    expect((await handlesInOrder(addr))[0]).toBe('zz-mail-exact');
  });

  it('an id is not cut off by twenty-five handles that hold it and sort before it', async () => {
    const target = await mk({ handle: 'zz-pk-exact' });
    await Promise.all(Array.from({ length: 25 }, (_, i) => mk({ handle: `aa-${target.id}-${i}` })));
    expect((await handlesInOrder(target.id))[0]).toBe('zz-pk-exact');
  });
});
