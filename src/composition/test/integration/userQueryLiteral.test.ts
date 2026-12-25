/**
 * `users(filter: { query })` matches the query text literally (hadron-internal#116;
 * cor:acl:070:02, cor:acl:070:01).
 *
 * Public identifiers (handle, githubUsername) match when they CONTAIN the text as written, email
 * only as the exact whole value (case ignored), and name only for a viewer who may see it. A `%`,
 * `_` or `\` in the query is a character to find, never a pattern, and the `total` count reads the
 * same `where` as the page, so both are pinned.
 *
 * Fixture: orgA holds the viewer and a co-member; orgB holds two strangers. None of the stored
 * values contains `%`, `\` or `_`, except where a test says so.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../api/graphql/schema/resolvers.js';

type Page = { items: Array<Record<string, unknown> & { id: string }>; total: number };
const usersQuery = (resolvers.Query as Record<string, (p: unknown, a: unknown, c: Context) => Promise<unknown>>)
  .users;
const users = async (query: string, c: Context) =>
  (await usersQuery(null, { filter: { query } }, c)) as Page;

type FieldResolver = (u: unknown, a: unknown, c: Context) => unknown;
const UserFields = resolvers.User as Record<string, FieldResolver>;
const field = async (name: string, row: unknown, c: Context) => {
  const r = UserFields[name];
  return r ? await r(row, {}, c) : (row as Record<string, unknown>)[name];
};

function ctx(userId?: string, roles: Context['roles'] = []): Context {
  return { workerCredential: null, db, userId, roles };
}

interface Fx {
  viewer: string;
  coMember: string;
  stranger: string;
  strangerGh: string;
}

async function build(): Promise<Fx> {
  const orgA = await db.organization.create({ data: { id: generateId(), name: 'OrgA', urn: 'lit-org-a' } });
  const orgB = await db.organization.create({ data: { id: generateId(), name: 'OrgB', urn: 'lit-org-b' } });
  const mk = (data: {
    handle: string; name: string; email: string; githubId: number; githubUsername: string; avatarUrl?: string;
  }) =>
    db.user.create({ data: { id: generateId(), ...data } });

  const viewer = await mk({
    handle: 'litviewer', name: 'Viewer Person', email: 'viewer@here.test', githubId: 71001, githubUsername: 'litviewer-gh',
  });
  const coMember = await mk({
    handle: 'litco', name: 'Annie Bee', email: 'co@here.test', githubId: 71002, githubUsername: 'litco-gh',
  });
  // The stranger's handle, name and GitHub name share nothing with the email's local part.
  const stranger = await mk({
    handle: 'qqstranger', name: 'Hidden Name', email: 'secret.person@other.test', githubId: 71003, githubUsername: 'qq-gh',
    avatarUrl: 'https://avatars.example.test/qqstranger.png',
  });
  const strangerGh = await mk({
    handle: 'qqtwo', name: 'Other Hidden', email: 'two@other.test', githubId: 71004, githubUsername: 'litxgh',
  });

  for (const [orgId, userId] of [
    [orgA.id, viewer.id],
    [orgA.id, coMember.id],
    [orgB.id, stranger.id],
    [orgB.id, strangerGh.id],
  ] as const) {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId, role: 'CONTRIBUTOR' } });
  }
  return { viewer: viewer.id, coMember: coMember.id, stranger: stranger.id, strangerGh: strangerGh.id };
}

describe('users(filter.query) matches the query text literally', () => {
  let fx: Fx;
  beforeEach(async () => {
    await cleanDb(db);
    fx = await build();
  });

  describe('a signed-in viewer who is no platform admin', () => {
    it.each(['%', '_', '%%', '__', '\\', '%_%'])('the query %j matches no user and counts none', async (q) => {
      const page = await users(q, ctx(fx.viewer));
      expect(page.items).toEqual([]);
      expect(page.total).toBe(0);
    });

    it('a `_` in the query is a character to find in a GitHub name, not any character', async () => {
      const page = await users('lit_gh', ctx(fx.viewer));
      expect(page.items.map((r) => r.id)).not.toContain(fx.strangerGh);
      expect(page.total).toBe(0);
    });

    it('a `%` inside a handle query does not stand for any run of characters', async () => {
      const page = await users('qq%r', ctx(fx.viewer));
      expect(page.items.map((r) => r.id)).not.toContain(fx.stranger);
      expect(page.total).toBe(0);
    });

    it('an email query with `%` finds nobody', async () => {
      for (const q of ['s%@other.test', '%@other.test', 'secret%']) {
        const page = await users(q, ctx(fx.viewer));
        expect(page.items).toEqual([]);
        expect(page.total).toBe(0);
      }
    });

    it('an email query with `_` where the address has another character finds nobody', async () => {
      const page = await users('secret_person@other.test', ctx(fx.viewer));
      expect(page.items).toEqual([]);
      expect(page.total).toBe(0);
    });

    it('a name query with `_` finds no co-member whose name has another character there', async () => {
      const page = await users('Annie_Bee', ctx(fx.viewer));
      expect(page.items.map((r) => r.id)).not.toContain(fx.coMember);
      expect(page.total).toBe(0);
    });

    it('still finds a stranger by the exact email, with case ignored', async () => {
      const page = await users('SECRET.Person@Other.test', ctx(fx.viewer));
      expect(page.items.map((r) => r.id)).toEqual([fx.stranger]);
      expect(page.total).toBe(1);
    });

    it('still finds an email that holds a `_` itself, written exactly (case ignored)', async () => {
      const u = await db.user.create({
        data: { id: generateId(), handle: 'qqthree', name: 'Third', email: 'lit_mail@other.test', githubId: 71005 },
      });
      const page = await users('LIT_MAIL@other.test', ctx(fx.viewer));
      expect(page.items.map((r) => r.id)).toEqual([u.id]);
      expect(page.total).toBe(1);
    });

    it('still finds a GitHub name and a handle by substring', async () => {
      expect((await users('xgh', ctx(fx.viewer))).items.map((r) => r.id)).toEqual([fx.strangerGh]);
      expect((await users('STRANGER', ctx(fx.viewer))).items.map((r) => r.id)).toEqual([fx.stranger]);
    });

    it("does not find a stranger by the stranger's name, in the page or the count", async () => {
      for (const q of ['Hidden Name', 'hidden', 'Name']) {
        const page = await users(q, ctx(fx.viewer));
        expect(page.items).toEqual([]);
        expect(page.total).toBe(0);
      }
    });

    it('still finds a co-member by part of the name', async () => {
      expect((await users('nnie b', ctx(fx.viewer))).items.map((r) => r.id)).toEqual([fx.coMember]);
    });

    it("a stranger's row carries id, handle, urn, githubUsername and avatarUrl, and no name, email or githubId", async () => {
      const c = ctx(fx.viewer);
      const [row] = (await users('secret.person@other.test', c)).items;
      expect(row.id).toBe(fx.stranger);
      expect(await field('handle', row, c)).toBe('qqstranger');
      expect(await field('urn', row, c)).toBe('hrn:user:qqstranger');
      expect(await field('githubUsername', row, c)).toBe('qq-gh');
      expect(await field('avatarUrl', row, c)).toBe('https://avatars.example.test/qqstranger.png');
      expect(await field('name', row, c)).toBeNull();
      expect(await field('email', row, c)).toBeNull();
      expect(await field('githubId', row, c)).toBeNull();
    });
  });

  describe('a platform admin', () => {
    it.each(['%', '_', '\\'])('the query %j is literal for an admin too', async (q) => {
      const page = await users(q, ctx(generateId(), ['ADMIN']));
      expect(page.items).toEqual([]);
      expect(page.total).toBe(0);
    });

    it('a blank query is still the full list', async () => {
      const page = await users('', ctx(generateId(), ['ADMIN']));
      expect(page.total).toBe(4);
    });
  });
});
