/**
 * #6779: `User.organizationMemberships` reads the memberships of one request's Users together (one query, not one per
 * User) and still decides who may see whose memberships per User, before the read (cor:dmo:040:03).
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());

const ctx = (userId: string | undefined, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;
const field = (u: { id: string }, c: Context): Promise<Array<{ organizationId: string; role: string }>> =>
  (resolvers as any).User.organizationMemberships(u, {}, c);
const membershipReads = () => vi.spyOn(db.orgMember, 'findMany');

let admin: { id: string }, person: { id: string }, other: { id: string }, third: { id: string };
let orgs: Array<{ id: string }>;

const mkUser = (tag: string) => db.user.create({ data: { githubUsername: `b6779-${tag}-${generateId()}`, name: `User ${tag}` } });
const mkOrg = (deleted = false) =>
  db.organization.create({ data: { name: 'Batch test', urn: `b6779-${generateId()}.example`, deletedAt: deleted ? new Date() : null } });
const join = (userId: string, organizationId: string, extra: { role?: 'READER' | 'ADMIN'; createdAt?: Date; deletedAt?: Date } = {}) =>
  db.orgMember.create({ data: { userId, organizationId, role: extra.role ?? 'READER', createdAt: extra.createdAt, deletedAt: extra.deletedAt } });

beforeEach(async () => {
  await cleanDb(db);
  [admin, person, other, third] = await Promise.all([mkUser('admin'), mkUser('person'), mkUser('other'), mkUser('third')]);
  orgs = await Promise.all([mkOrg(), mkOrg(), mkOrg(), mkOrg(true)]);
  await join(person.id, orgs[0].id);
  await join(person.id, orgs[1].id, { role: 'ADMIN' });
  await join(other.id, orgs[2].id);
});

describe('#6779: one read for the Users of a request', () => {
  it('a page of N Users issues one membership read, not N (red on main: N)', async () => {
    const spy = membershipReads();
    const c = ctx(admin.id, { roles: ['ADMIN'] });
    const rows = await Promise.all([person, other, third, admin].map((u) => field(u, c)));
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(rows.map((r) => r.length)).toEqual([2, 1, 0, 0]);
  });

  it('the users list at a platform ADMIN: one read for the whole page, each User with its own memberships', async () => {
    const spy = membershipReads();
    const result = await server.executeOperation(
      { query: '{ users(limit: 50) { items { id organizationMemberships { organization { id } role } } } }' },
      { contextValue: ctx(admin.id, { roles: ['ADMIN'] }) },
    );
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    if (result.body.kind !== 'single') throw Error('Expected single response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(calls).toBe(1);
    const items = (result.body.singleResult.data as any).users.items as Array<{ id: string; organizationMemberships: Array<{ organization: { id: string }; role: string }> }>;
    const of = (id: string) => items.find((i) => i.id === id)!.organizationMemberships;
    expect(of(person.id)).toEqual([{ organization: { id: orgs[0].id }, role: 'READER' }, { organization: { id: orgs[1].id }, role: 'ADMIN' }]);
    expect(of(other.id)).toEqual([{ organization: { id: orgs[2].id }, role: 'READER' }]);
    expect(of(third.id)).toEqual([]);
  });

  it('the organizations are read once for the page, and `organization { members }` still answers (loaded when asked)', async () => {
    const orgSpy = vi.spyOn(db.organization, 'findMany');
    const memberSpy = membershipReads();
    const result = await server.executeOperation(
      { query: '{ users(limit: 50) { items { id organizationMemberships { organization { id members { user { id } role } } } } } }' },
      { contextValue: ctx(admin.id, { roles: ['ADMIN'] }) },
    );
    const orgReads = orgSpy.mock.calls.filter((c) => (c[0] as any)?.where?.id?.in).length;
    orgSpy.mockRestore();
    memberSpy.mockRestore();
    if (result.body.kind !== 'single') throw Error('Expected single response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(orgReads).toBe(1);
    const items = (result.body.singleResult.data as any).users.items as Array<{ id: string; organizationMemberships: Array<{ organization: { id: string; members: Array<{ user: { id: string }; role: string }> } }> }>;
    const first = items.find((i) => i.id === person.id)!.organizationMemberships.find((m) => m.organization.id === orgs[0].id)!.organization;
    expect(first.members.map((m) => m.user.id)).toEqual([person.id]);
  });

  it('a platform ADMIN and OWNER reading another User get that User\'s live memberships', async () => {
    for (const role of ['ADMIN', 'OWNER'] as const) {
      expect((await field(person, ctx(admin.id, { roles: [role] }))).map((m) => m.organizationId)).toEqual([orgs[0].id, orgs[1].id]);
    }
  });

  it('a mixed page read by a person: their own memberships, [] for everyone else (the gate is per User)', async () => {
    const spy = membershipReads();
    const c = ctx(person.id);
    const [mine, theirs, none] = await Promise.all([field(person, c), field(other, c), field(third, c)]);
    expect(mine.map((m) => m.organizationId)).toEqual([orgs[0].id, orgs[1].id]);
    expect(theirs).toEqual([]);
    expect(none).toEqual([]);
    // Only the User the caller may see is read: nobody else's id reaches the query.
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0][0] as any).where.userId.in).toEqual([person.id]);
    spy.mockRestore();
  });

  it('App keys, runs, impersonation, refused bindings and userless contexts: [] and no read at all', async () => {
    const imp = { sessionId: 'imp', actorUserId: admin.id, orgId: orgs[0].id, expiresAt: new Date(Date.now() + 60_000) };
    const spy = membershipReads();
    for (const c of [
      ctx(person.id, { impersonation: imp }),
      ctx(person.id, { appKeyId: 'key', appId: 'app' }),
      ctx(undefined, { appKeyId: 'key', appId: 'app' }),
      ctx(person.id, { clientId: 'run:synthetic' }),
      ctx(person.id, { sessionBindingRefused: true }),
      ctx(undefined),
    ]) {
      expect(await Promise.all([field(person, c), field(other, c)])).toEqual([[], []]);
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('only live memberships of live organizations, in creation order (createdAt, then id), for each User of the batch', async () => {
    const t = (n: number) => new Date(Date.UTC(2026, 0, n));
    await cleanDb(db);
    [admin, person, other] = await Promise.all([mkUser('admin'), mkUser('person'), mkUser('other')]);
    orgs = await Promise.all([mkOrg(), mkOrg(), mkOrg(), mkOrg(true)]);
    await join(person.id, orgs[2].id, { createdAt: t(3) });
    await join(person.id, orgs[0].id, { createdAt: t(1) });
    await join(person.id, orgs[1].id, { createdAt: t(2), deletedAt: t(9) }); // membership removed
    await join(person.id, orgs[3].id, { createdAt: t(4) }); // organization deleted
    await join(other.id, orgs[1].id, { createdAt: t(2) });
    await join(other.id, orgs[0].id, { createdAt: t(1) });
    const c = ctx(admin.id, { roles: ['ADMIN'] });
    const [p, o] = await Promise.all([field(person, c), field(other, c)]);
    expect(p.map((m) => m.organizationId)).toEqual([orgs[0].id, orgs[2].id]);
    expect(o.map((m) => m.organizationId)).toEqual([orgs[0].id, orgs[1].id]);
  });

  it('the list stays unpaged: a User in 25 organizations gets all 25', async () => {
    const many = await Promise.all(Array.from({ length: 25 }, () => mkOrg()));
    for (const o of many) await join(third.id, o.id);
    const rows = await field(third, ctx(admin.id, { roles: ['ADMIN'] }));
    expect(rows).toHaveLength(25);
  });

  it('nothing is kept between requests: a membership added after a read shows in the next request', async () => {
    expect(await field(third, ctx(admin.id, { roles: ['ADMIN'] }))).toEqual([]);
    await join(third.id, orgs[0].id);
    expect((await field(third, ctx(admin.id, { roles: ['ADMIN'] }))).map((m) => m.organizationId)).toEqual([orgs[0].id]);
  });

  it('the same User asked twice in one request shares the one read', async () => {
    const spy = membershipReads();
    const c = ctx(admin.id, { roles: ['ADMIN'] });
    const [a, b] = await Promise.all([field(person, c), field(person, c)]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(a).toEqual(b);
  });

  it('a failed read rejects every User waiting on it, and the next ask opens a new batch', async () => {
    const spy = vi.spyOn(db.orgMember, 'findMany').mockRejectedValueOnce(new Error('boom'));
    const c = ctx(admin.id, { roles: ['ADMIN'] });
    const settled = await Promise.allSettled([field(person, c), field(other, c)]);
    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    spy.mockRestore();
    expect((await field(person, c)).length).toBe(2);
  });
});
