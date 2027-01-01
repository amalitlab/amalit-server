/**
 * amalit-server#8588: `Organization.members` answers the roster on every door that returns an organization nested in another
 * entity, behind the read gate that door already passed (cor:acl:110:02: a nested organization answers as `organization(ref:)`
 * does for this caller). On main each door below handed back a row with no roster, and the non-null field answered
 * INTERNAL_SERVER_ERROR.
 *
 * The six doors: `App.organization`, `AgentOrgGrant.organization`, `Memory.organization`, `MemorySubscription.organization` (the
 * shared nested loader), `ImpersonationSession.organization` and `createUserInvitation { organization }`.
 *
 * Who gets what (the gate comment's binding scope):
 * - an OWNER or ADMIN reads every `role`; a READER reads the roster with only their own `role` (cor:acl:070:01);
 * - a caller who may not read the organization gets `organization: null` (the nested doors) or the closed projection with an
 *   empty roster (the impersonation door, whose field is non-null); a revoked member and a former member are such callers;
 * - an App key gets `organization: null` on a nested door (no user id, so the reader gate refuses it; `[]` stays the answer of
 *   `organizations()`, pinned in organizationMembersCaller200.test.ts);
 * - a deleted organization is null on a nested door, as `organization(ref:)` is, even for a platform admin.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { attachOrganizationMembers } from '../../modules/auth/lib/auth/userOrganizationMemberships.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());

const ROSTER = 'members { role user { id } }';

let org: string, other: string;
let owner: string, admin: string, reader: string, outsider: string, revoked: string, platformAdmin: string;
let app: string, memory: string, publicElsewhere: string, agent: string;

const as = (userId: string | undefined, extra: Partial<Context> = {}): Context =>
  ({ workerCredential: null, db, userId, roles: userId === platformAdmin ? ['ADMIN'] : ['READER'], ...extra }) as Context;

async function ask(ctx: Context, query: string, variables: Record<string, unknown> = {}) {
  const result = await server.executeOperation({ query, variables }, { contextValue: ctx });
  if (result.body.kind !== 'single') throw new Error('incremental response');
  const { data, errors } = result.body.singleResult;
  return { data: JSON.parse(JSON.stringify(data ?? null)), errors: (errors ?? []).map((e) => `${e.extensions?.code}: ${e.message} @ ${(e.path ?? []).join('.')}`) };
}

beforeEach(async () => {
  await cleanDb(db);
  const user = (handle: string, roles: string[] = ['READER']) =>
    db.user.create({ data: { id: generateId(), handle: `${handle}-${generateId().slice(-6).toLowerCase()}`, roles: roles as never } });
  [owner, admin, reader, outsider, revoked, platformAdmin] = (await Promise.all([
    user('o8588'), user('a8588'), user('r8588'), user('x8588'), user('v8588'), user('p8588', ['ADMIN']),
  ])).map((u) => u.id);
  org = (await db.organization.create({ data: { name: 'Org 8588', urn: `org-8588-${generateId().toLowerCase()}` } })).id;
  other = (await db.organization.create({ data: { name: 'Other 8588', urn: `other-8588-${generateId().toLowerCase()}` } })).id;
  await db.orgMember.create({ data: { organizationId: org, userId: owner, role: 'OWNER', createdAt: new Date('2026-01-01T00:00:00Z') } });
  await db.orgMember.create({ data: { organizationId: org, userId: admin, role: 'ADMIN', createdAt: new Date('2026-01-02T00:00:00Z') } });
  await db.orgMember.create({ data: { organizationId: org, userId: reader, role: 'READER', createdAt: new Date('2026-01-03T00:00:00Z') } });
  await db.orgMember.create({ data: { organizationId: org, userId: revoked, role: 'READER', createdAt: new Date('2026-01-04T00:00:00Z'), deletedAt: new Date() } });
  app = (await db.app.create({ data: { organizationId: org, name: 'App 8588', urn: `${org.toLowerCase()}:app` } })).id;
  // App participation does not confer membership of its owning organization: the outsider and the revoked member read the App.
  await db.appMember.createMany({ data: [{ appId: app, userId: outsider, role: 'member' }, { appId: app, userId: revoked, role: 'member' }] });
  memory = (await db.memory.create({ data: { organizationId: org, name: 'public', urn: `${org.toLowerCase()}:public`, class: 'knowledge', visibility: 'PUBLIC' } })).id;
  publicElsewhere = (await db.memory.create({ data: { organizationId: other, name: 'shared', urn: `${other.toLowerCase()}:shared`, class: 'knowledge', visibility: 'PUBLIC' } })).id;
  await db.memorySubscription.create({ data: { memoryId: publicElsewhere, organizationId: org } });
  agent = (await db.agent.create({ data: { organizationId: org, name: 'agent 8588', urn: `${org.toLowerCase()}:agent`, visibility: 'ORGANIZATION', createdBy: owner } })).id;
  await db.agentOrgGrant.create({ data: { orgId: org, agentId: agent, activatedAt: new Date() } });
});

/** The live roster in creation order, with the role each caller may see: all of them, or only their own. */
const roster = (viewer: 'all' | string) => [owner, admin, reader].map((id, i) => ({
  role: viewer === 'all' || viewer === id ? ['OWNER', 'ADMIN', 'READER'][i] : null,
  user: { id },
}));

/** Each door: a query reaching an organization nested in another entity, and where the organization sits in the answer. */
const DOORS = {
  'App.organization': {
    query: `query($r: ID!) { app(ref: $r) { id organization { id ${ROSTER} } } }`,
    vars: () => ({ r: app }),
    pick: (d: any) => d.app.organization,
  },
  'AgentOrgGrant.organization': {
    query: `query($r: ID!) { agent(ref: $r) { orgGrants { organization { id ${ROSTER} } } } }`,
    vars: () => ({ r: agent }),
    pick: (d: any) => d.agent.orgGrants[0].organization,
  },
  'Memory.organization': {
    query: `query($r: ID!) { memory(ref: $r) { id organization { id ${ROSTER} } } }`,
    vars: () => ({ r: memory }),
    pick: (d: any) => d.memory.organization,
  },
  'MemorySubscription.organization': {
    query: `query($r: ID!) { memory(ref: $r) { subscriptions { organization { id ${ROSTER} } } } }`,
    vars: () => ({ r: publicElsewhere }),
    pick: (d: any) => d.memory.subscriptions[0].organization,
  },
} as const;
type Door = keyof typeof DOORS;
const doors = Object.keys(DOORS) as Door[];

async function through(door: Door, ctx: Context) {
  const { query, vars, pick } = DOORS[door];
  const { data, errors } = await ask(ctx, query, vars());
  expect(errors, door).toEqual([]);
  return pick(data);
}

describe('#8588 the shared nested loader: a member reads the roster', () => {
  it.each(doors)('%s: an OWNER reads every member with every role', async (door) => {
    expect(await through(door, as(owner))).toEqual({ id: org, members: roster('all') });
  });

  it.each(doors)('%s: an ADMIN reads every member with every role', async (door) => {
    expect(await through(door, as(admin))).toEqual({ id: org, members: roster('all') });
  });

  it.each(doors)('%s: a READER reads the roster with only their own role', async (door) => {
    expect(await through(door, as(reader))).toEqual({ id: org, members: roster(reader) });
  });

  it.each(doors)('%s: the nested roster equals organization(ref:).members for the same caller', async (door) => {
    for (const caller of [owner, reader, platformAdmin]) {
      const direct = await ask(as(caller), `query($r: ID!) { organization(ref: $r) { id ${ROSTER} } }`, { r: org });
      expect(direct.errors).toEqual([]);
      expect(await through(door, as(caller)), caller).toEqual(direct.data.organization);
    }
  });
});

describe('#8588 the shared nested loader: no roster for a caller the reader gate refuses', () => {
  // Only the doors a non-member can reach the parent of: the App (an App member), the Memory and the subscription (PUBLIC).
  const reachable = ['App.organization', 'Memory.organization', 'MemorySubscription.organization'] as const;

  it.each(reachable)('%s: a non-member reads the parent and gets organization: null', async (door) => {
    expect(await through(door, as(outsider))).toBeNull();
  });

  it.each(reachable)('%s: a revoked member reads the parent and gets organization: null', async (door) => {
    expect(await through(door, as(revoked))).toBeNull();
  });

  it('Memory.organization: an App key of the organization reads a PUBLIC memory and gets organization: null', async () => {
    const { data, errors } = await ask(as(undefined, { appKeyId: generateId(), appId: app }), DOORS['Memory.organization'].query, { r: memory });
    expect(errors).toEqual([]);
    expect(data.memory).toEqual({ id: memory, organization: null });
  });

  it.each(['App.organization', 'Memory.organization'] as const)('%s: a deleted organization is null, even for a platform admin', async (door) => {
    expect(await through(door, as(platformAdmin))).toEqual({ id: org, members: roster('all') });
    await db.organization.update({ where: { id: org }, data: { deletedAt: new Date() } });
    expect((await ask(as(platformAdmin), `query($r: ID!) { organization(ref: $r) { id } }`, { r: org })).data.organization).toBeNull();
    expect(await through(door, as(platformAdmin))).toBeNull();
  });

  /**
   * #8619 F1: every Prisma roster read the request makes through its context's `db`, by its shape, not by a word in its
   * arguments. A roster read is any `orgMember.findMany` (the gate's own read of the caller is a `findFirst`) or an
   * `organization` read that selects or includes `members` (the batched loader's). Counting only the second would pass a door
   * that read the roster eagerly through orgMember. Not seen (#8815 item 5): a raw query (`$queryRaw`), a read through a
   * transaction client, or one through the shared `db` instead of the context's.
   *
   * #8815 item 1: the batched loader reads on a later macrotask (`setImmediate`), which can land after the response; a door
   * that asked for the roster eagerly would then read it unseen. So the count does not answer at the response: it awaits every
   * `organization` or `orgMember` call of this context still in flight, and answers once QUIET_TURNS macrotasks in a row brought
   * no new one (at most MAX_TURNS rounds; a turn spent waiting on a call is not a quiet one). A read chained up to QUIET_TURNS macrotasks behind the last one is seen; the two late controls below
   * prove it. Still not seen: a read chained behind a call to another model (those calls are not wrapped: wrapping would start
   * Prisma's lazy promises early and break an array `$transaction`).
   * `late`, for those controls only, runs with the request's context once the response is back.
   */
  const QUIET_TURNS = 3;
  const MAX_TURNS = 100;
  async function rosterReads(query: string, late?: (ctx: Context) => void) {
    const reads: string[] = [];
    let calls = 0;
    const inFlight = new Set<Promise<unknown>>();
    const counting = new Proxy(db, {
      get: (t, p, r) => {
        const v = Reflect.get(t, p, r);
        if (p !== 'organization' && p !== 'orgMember') return v;
        return new Proxy(v as object, {
          get: (m, q, mr) => {
            const f = Reflect.get(m, q, mr);
            if (typeof f !== 'function') return f;
            return (...a: unknown[]) => {
              const arg = (a[0] ?? {}) as { select?: { members?: unknown }; include?: { members?: unknown } };
              const roster = p === 'orgMember' ? q === 'findMany' : !!(arg.select?.members ?? arg.include?.members);
              if (roster) reads.push(`${String(p)}.${String(q)}`);
              calls += 1;
              const call = Promise.resolve(f.apply(m, a));
              // `settled` is the loop's own copy of the call: it removes itself from `inFlight` when the call ends, and its `catch`
              // swallows a rejection of this copy only, so awaiting `inFlight` below never throws. The caller still gets `call`,
              // so a rejection reaches it unchanged.
              const settled = call.finally(() => inFlight.delete(settled)).catch(() => undefined);
              inFlight.add(settled);
              return call;
            };
          },
        });
      },
    });
    const ctx = as(owner, { db: counting as typeof db });
    const { errors } = await ask(ctx, query, { r: app });
    expect(errors).toEqual([]);
    late?.(ctx);
    // `seen` starts here, after `late` has run: a call `late` made synchronously is already counted in `calls` and in flight, and the first turn awaits it.
    for (let turn = 0, quiet = 0, seen = calls; quiet < QUIET_TURNS; turn += 1) {
      expect(turn, 'the database never went quiet').toBeLessThan(MAX_TURNS);
      while (inFlight.size > 0) await Promise.all(inFlight);
      await new Promise((settled) => setImmediate(settled));
      quiet = inFlight.size === 0 && calls === seen ? quiet + 1 : 0;
      seen = calls;
    }
    return reads;
  }

  it('an organization nobody selects the roster of reads no roster', async () => {
    expect(await rosterReads(`query($r: ID!) { app(ref: $r) { organization { id name } } }`)).toEqual([]);
  });

  it('the control: the same door with the roster selected reads it exactly once', async () => {
    expect(await rosterReads(`query($r: ID!) { app(ref: $r) { organization { id ${ROSTER} } } }`)).toEqual(['organization.findMany']);
  });

  /** #8815 (BLIND F1 at 6311210a): the count sees an eager roster read that lands after the response, even a chained one. */
  it('the late controls: a roster read asked after the response, directly or two macrotasks on, is counted', async () => {
    const NO_ROSTER = `query($r: ID!) { app(ref: $r) { organization { id name } } }`;
    const eager = (ctx: Context) => { void attachOrganizationMembers(ctx, { id: org }).members(); };
    expect(await rosterReads(NO_ROSTER, eager)).toEqual(['organization.findMany']);
    const chained = (ctx: Context) => { setImmediate(() => setImmediate(() => eager(ctx))); };
    expect(await rosterReads(NO_ROSTER, chained)).toEqual(['organization.findMany']);
  });
});

describe('#8588 ImpersonationSession.organization', () => {
  async function session(by: string, targetUser: string) {
    return (await db.impersonationSession.create({ data: { id: generateId(), adminUserId: by, targetUserId: targetUser, organizationId: org, expiresAt: new Date(Date.now() + 600_000) } })).id;
  }
  const READ = `query($r: ID!) { impersonationSession(ref: $r) { organization { id ${ROSTER} } } }`;

  it('a member who may read the organization reads the roster, roles as the caller may see them', async () => {
    const id = await session(admin, reader);
    const asAdmin = await ask(as(admin), READ, { r: id });
    expect(asAdmin.errors).toEqual([]);
    expect(asAdmin.data.impersonationSession.organization).toEqual({ id: org, members: roster('all') });
  });

  it('a READER who started the session reads the roster with only their own role (#8619 F3)', async () => {
    // A READER reaches the session only through the self branch of canAdministerSession: they started it.
    const id = await session(reader, owner);
    const asReader = await ask(as(reader), READ, { r: id });
    expect(asReader.errors).toEqual([]);
    expect(asReader.data.impersonationSession.organization).toEqual({ id: org, members: roster(reader) });
  });

  it('a former member who started the session never gets a roster row: the closed projection lists none', async () => {
    const id = await session(admin, reader);
    await db.orgMember.updateMany({ where: { organizationId: org, userId: admin }, data: { deletedAt: new Date() } });
    const after = await ask(as(admin), READ, { r: id });
    expect(after.errors).toEqual([]);
    expect(after.data.impersonationSession.organization).toEqual({ id: org, members: [] });
  });

  it('a deleted organization answers with the closed projection, even for a platform admin', async () => {
    const id = await session(admin, reader);
    expect((await ask(as(platformAdmin), READ, { r: id })).data.impersonationSession.organization.members).toHaveLength(3);
    await db.organization.update({ where: { id: org }, data: { deletedAt: new Date() } });
    const after = await ask(as(platformAdmin), READ, { r: id });
    expect(after.errors).toEqual([]);
    expect(after.data.impersonationSession.organization).toEqual({ id: org, members: [] });
  });
});

describe('#8588 createUserInvitation { organization { members } }', () => {
  it('the ADMIN who creates the invitation reads the roster of its organization', async () => {
    const { data, errors } = await ask(as(admin), `mutation($o: ID!) { createUserInvitation(orgRef: $o, memberRole: READER) { organization { id ${ROSTER} } } }`, { o: org });
    expect(errors).toEqual([]);
    expect(data.createUserInvitation.organization).toEqual({ id: org, members: roster('all') });
  });
});
