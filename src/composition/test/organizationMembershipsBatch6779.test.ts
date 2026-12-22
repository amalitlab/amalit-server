/**
 * #6779: `User.organizationMemberships` reads the memberships of one request's Users together (one query, not one per
 * User) and still decides who may see whose memberships per User, before the read (cor:dmo:040:03).
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

afterEach(() => vi.restoreAllMocks());

beforeEach(async () => {
  await cleanDb(db);
  [admin, person, other, third] = await Promise.all([mkUser('admin'), mkUser('person'), mkUser('other'), mkUser('third')]);
  orgs = await Promise.all([mkOrg(), mkOrg(), mkOrg(), mkOrg(true)]);
  // Distinct `createdAt`: the read orders by `createdAt, id`, and two rows created in the same instant would tie, leaving the
  // order to the random `id` (#7811). The assertions below rest on `orgs[0]` coming before `orgs[1]`.
  await join(person.id, orgs[0].id, { createdAt: new Date('2026-01-01T00:00:00Z') });
  await join(person.id, orgs[1].id, { role: 'ADMIN', createdAt: new Date('2026-01-02T00:00:00Z') });
  await join(other.id, orgs[2].id);
});

describe('#6779: one read for the Users of a request', () => {
  it('a page of N Users issues one membership read, not N', async () => {
    const spy = membershipReads();
    const c = ctx(admin.id, { roles: ['ADMIN'] });
    const rows = await Promise.all([person, other, third, admin].map((u) => field(u, c)));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => r.length)).toEqual([2, 1, 0, 0]);
  });

  it('the users list at a platform ADMIN: one read for the whole page, each User with its own memberships', async () => {
    const spy = membershipReads();
    const result = await server.executeOperation(
      { query: '{ users(limit: 50) { items { id organizationMemberships { organization { id } role } } } }' },
      { contextValue: ctx(admin.id, { roles: ['ADMIN'] }) },
    );
    const calls = spy.mock.calls.length;
    if (result.body.kind !== 'single') throw Error('Expected single response');
    expect(result.body.singleResult.errors).toBeUndefined();
    expect(calls).toBe(1);
    const items = (result.body.singleResult.data as any).users.items as Array<{ id: string; organizationMemberships: Array<{ organization: { id: string }; role: string }> }>;
    const membershipsOfUser = (id: string) => items.find((i) => i.id === id)!.organizationMemberships;
    expect(membershipsOfUser(person.id)).toEqual([{ organization: { id: orgs[0].id }, role: 'READER' }, { organization: { id: orgs[1].id }, role: 'ADMIN' }]);
    expect(membershipsOfUser(other.id)).toEqual([{ organization: { id: orgs[2].id }, role: 'READER' }]);
    expect(membershipsOfUser(third.id)).toEqual([]);
  });

  it('the organizations and their members are read once for the page, however many Users and organizations', async () => {
    const orgReads = vi.spyOn(db.organization, 'findMany');
    const orgOne = vi.spyOn(db.organization, 'findUnique');
    const result = await server.executeOperation(
      { query: '{ users(limit: 50) { items { id organizationMemberships { organization { id name urn members { user { id } role } } } } } }' },
      { contextValue: ctx(admin.id, { roles: ['ADMIN'] }) },
    );
    if (result.body.kind !== 'single') throw Error('Expected single response');
    expect(result.body.singleResult.errors).toBeUndefined();
    // One read of the organizations, one of their members; no read per organization.
    expect(orgReads).toHaveBeenCalledTimes(2);
    expect(orgOne).not.toHaveBeenCalled();
    const items = (result.body.singleResult.data as any).users.items as Array<{ id: string; organizationMemberships: Array<{ organization: { id: string; name: string; urn: string; members: Array<{ user: { id: string }; role: string }> } }> }>;
    const orgOf = (userId: string, orgId: string) => items.find((i) => i.id === userId)!.organizationMemberships.find((m) => m.organization.id === orgId)!.organization;
    // The other fields of the organization come with the row; the members are the live ones, with their user.
    expect(orgOf(person.id, orgs[0].id)).toMatchObject({ name: 'Batch test', urn: expect.stringContaining('b6779-') });
    expect(orgOf(person.id, orgs[0].id).members).toEqual([{ user: { id: person.id }, role: 'READER' }]);
    expect(orgOf(other.id, orgs[2].id).members).toEqual([{ user: { id: other.id }, role: 'READER' }]);
  });

  it('the members of an organization are the live ones in creation order, and a removed member is left out', async () => {
    await join(third.id, orgs[0].id, { createdAt: new Date(Date.UTC(2030, 0, 1)) });
    const gone = await mkUser('gone');
    await join(gone.id, orgs[0].id, { deletedAt: new Date() });
    const [row] = await field(person, ctx(admin.id, { roles: ['ADMIN'] }));
    const members = await (row as any).organization.members();
    expect(members.map((m: any) => m.userId)).toEqual([person.id, third.id]);
  });

  it('two request contexts batch on their own', async () => {
    const reads = vi.spyOn(db.orgMember, 'findMany');
    const a = ctx(admin.id, { roles: ['ADMIN'] });
    const b = ctx(admin.id, { roles: ['ADMIN'] });
    await Promise.all([field(person, a), field(other, a), field(person, b), field(other, b)]);
    expect(reads).toHaveBeenCalledTimes(2);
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
    expect(a).toEqual(b);
  });

  it('a failed read rejects every User waiting on it, and the next ask opens a new batch', async () => {
    const spy = vi.spyOn(db.orgMember, 'findMany').mockRejectedValueOnce(new Error('boom'));
    const c = ctx(admin.id, { roles: ['ADMIN'] });
    const settled = await Promise.allSettled([field(person, c), field(other, c)]);
    expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected']);
    expect((await field(person, c)).length).toBe(2);
  });
});
