/**
 * hadron-internal#180: `ImpersonationSession.adminUser` / `targetUser` answer field by field as cor:acl:070 does for any `User`
 * (spec revision used: cor:acl:070:01 "Field-visibility matrix", NOT_APPROVED, node revision 8 of cor:acl:070:01 and 7 of cor:acl:070:00, read on 2026-12-26).
 *
 * `id`, `handle` and `urn` are always visible. `name`, `email` and the account fields behind the same gate are visible to the person
 * themselves, to a platform admin, and to a viewer who shares a live organization with the person. A viewer who has left the
 * organization (membership ended, or the row soft-deleted) reads them as null, and the organization membership list is withheld.
 * One test per producer of the session, and per class of caller: member, former member, platform admin, self.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { credentialContextOf } from '../../modules/auth/test/credentialContext.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
afterAll(() => server.stop());

/** Every field of User the cor:acl:070 gate covers, plus the three that are always visible and the two relation fields. */
const U = `id handle urn name email roles policy googleId appleId githubId identityProvider externalId externalAppId linkedAt maxReferrals
  organizationMembershipsWithheld organizationMemberships { role } sharedOrganizations { total }`;
const BOTH = `adminUser { ${U} } targetUser { ${U} }`;

type U = { id: string; handle: string };
let org: { id: string };
let admin: U;
let target: U;
let colleague: U;
let platformAdmin: U;

const asUser = (u: { id: string }, roles: string[] = []): Context => ({ db, userId: u.id, roles }) as Context;
async function ask(ctx: Context, query: string, variables: Record<string, unknown> = {}) {
  const response = await server.executeOperation({ query, variables }, { contextValue: ctx });
  if (response.body.kind !== 'single') throw new Error('incremental response');
  const { data, errors } = response.body.singleResult;
  return { data: JSON.parse(JSON.stringify(data ?? null)), errors: (errors ?? []).map((e) => e.message) };
}
async function start(): Promise<{ sessionId: string; token: string }> {
  const { data, errors } = await ask(asUser(admin), `mutation($o: String!, $u: String!) {
    startImpersonation(orgRef: $o, userRef: $u, reason: "ticket") { token session { id } } }`, { o: org.id, u: target.id });
  expect(errors).toEqual([]);
  return { sessionId: data.startImpersonation.session.id, token: data.startImpersonation.token };
}
const leave = (userId: string) => db.orgMember.updateMany({ where: { organizationId: org.id, userId }, data: { deletedAt: new Date() } });
const read = `query($r: ID!) { impersonationSession(ref: $r) { ${BOTH} } }`;

const gh = (handle: string) => 18000 + [...handle].reduce((a, c) => a + c.charCodeAt(0), 0);
const handleOf = (u: U) => u.handle;
/** What a viewer who may not see the person's personal fields reads: identity only. */
const HIDDEN = (u: U) => ({
  id: u.id, handle: u.handle, urn: `hrn:user:${u.handle}`, name: null, email: null, roles: [], policy: null, googleId: null, appleId: null,
  githubId: null, identityProvider: null, externalId: null, externalAppId: null, linkedAt: null, maxReferrals: null,
  organizationMembershipsWithheld: true, organizationMemberships: [], sharedOrganizations: { total: 0 },
});
const SEEN = (u: U) => ({ ...HIDDEN(u), name: handleOf(u), email: `${u.handle}@x.io`, policy: { p: u.handle }, googleId: `g-${u.handle}`,
  appleId: `a-${u.handle}`, githubId: gh(u.handle), identityProvider: 'GOOGLE', externalId: `e-${u.handle}`, externalAppId: null,
  linkedAt: expect.any(String), maxReferrals: 3 });

beforeEach(async () => {
  await cleanDb(db);
  const mk = (handle: string, roles: string[] = ['READER']) => db.user.create({ data: {
    id: generateId(), handle, name: handle, email: `${handle}@x.io`, roles: roles as never, policy: { p: handle }, googleId: `g-${handle}`,
    appleId: `a-${handle}`, githubId: gh(handle), identityProvider: 'GOOGLE', externalId: `e-${handle}`,
    linkedAt: new Date(), maxReferrals: 3 } });
  admin = await mk('i180admin'); target = await mk('i180target'); colleague = await mk('i180colleague');
  platformAdmin = await mk('i180platform', ['ADMIN']);
  org = await db.organization.create({ data: { id: generateId(), name: 'Org 180', urn: 'org-180' } });
  for (const [u, role] of [[admin, 'ADMIN'], [target, 'CONTRIBUTOR'], [colleague, 'ADMIN']] as const) {
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role } });
  }
});

describe('ImpersonationSession.adminUser / targetUser, per caller class (cor:acl:070:01)', () => {
  it('member: an org admin who shares the organization reads the personal fields of both', async () => {
    const { sessionId } = await start();
    const { data, errors } = await ask(asUser(colleague), read, { r: sessionId });
    expect(errors).toEqual([]);
    const s = data.impersonationSession;
    expect({ n: s.adminUser.name, e: s.adminUser.email }).toEqual({ n: admin.handle, e: `${admin.handle}@x.io` });
    expect({ n: s.targetUser.name, e: s.targetUser.email }).toEqual({ n: target.handle, e: `${target.handle}@x.io` });
    // Someone else's membership list is withheld even from a co-member (cor:dmo:040:03); the account fields follow the gate.
    expect(s.targetUser).toMatchObject({ googleId: `g-${target.handle}`, policy: { p: target.handle }, organizationMembershipsWithheld: true });
  });

  it('self: the audit actor reads their own full record', async () => {
    const { sessionId } = await start();
    const { data } = await ask(asUser(admin), read, { r: sessionId });
    expect(data.impersonationSession.adminUser).toEqual(expect.objectContaining({ name: admin.handle, email: `${admin.handle}@x.io`, googleId: `g-${admin.handle}`, organizationMembershipsWithheld: false }));
  });

  for (const how of ['soft-deleted membership', 'removed membership'] as const) {
    it(`former member (${how}): the audit actor keeps their own record and reads the target's identity only`, async () => {
      const { sessionId } = await start();
      if (how === 'soft-deleted membership') await leave(admin.id);
      else await db.orgMember.deleteMany({ where: { organizationId: org.id, userId: admin.id } });
      const { data, errors } = await ask(asUser(admin), read, { r: sessionId });
      expect(errors).toEqual([]);
      expect(data.impersonationSession.targetUser).toEqual(HIDDEN(target));
      expect(data.impersonationSession.adminUser).toEqual(expect.objectContaining({ name: admin.handle, email: `${admin.handle}@x.io` }));
    });
  }

  it('former member who still shares ANOTHER organization with the target reads what cor:acl:070 allows', async () => {
    const { sessionId } = await start();
    await leave(admin.id);
    const other = await db.organization.create({ data: { id: generateId(), name: 'Org 180b', urn: 'org-180b' } });
    await db.orgMember.createMany({ data: [{ organizationId: other.id, userId: admin.id, role: 'READER' }, { organizationId: other.id, userId: target.id, role: 'READER' }] });
    const { data } = await ask(asUser(admin), read, { r: sessionId });
    expect(data.impersonationSession.targetUser).toMatchObject({ name: target.handle, email: `${target.handle}@x.io` });
  });

  it('a live member reads the target as identity only once the target\'s own membership is revoked (deletedAt set)', async () => {
    const { sessionId } = await start();
    await leave(target.id);
    const { data, errors } = await ask(asUser(colleague), read, { r: sessionId });
    expect(errors).toEqual([]);
    expect(data.impersonationSession.targetUser).toEqual(HIDDEN(target));
    expect(data.impersonationSession.adminUser).toMatchObject({ name: admin.handle, email: `${admin.handle}@x.io` });
  });

  it('platform admin: reads every personal field of both', async () => {
    const { sessionId } = await start();
    const { data } = await ask(asUser(platformAdmin, ['ADMIN']), read, { r: sessionId });
    expect(data.impersonationSession.adminUser).toEqual(expect.objectContaining({ name: admin.handle, email: `${admin.handle}@x.io` }));
    expect(data.impersonationSession.targetUser).toEqual(expect.objectContaining({ name: target.handle, email: `${target.handle}@x.io`, googleId: `g-${target.handle}` }));
  });
});

describe('the same fields through every producer of the session', () => {
  it('stopImpersonation by id and the start payload: a former member reads the target as identity only', async () => {
    const a = await start();
    await leave(admin.id);
    const stopped = await ask(asUser(admin), `mutation($i: ID) { stopImpersonation(id: $i) { ${BOTH} } }`, { i: a.sessionId });
    expect(stopped.errors).toEqual([]);
    expect(stopped.data.stopImpersonation.targetUser).toEqual(HIDDEN(target));
    // A platform admin starting a session and a member listing them see the person.
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: admin.id }, data: { deletedAt: null } });
    const listed = await ask(asUser(colleague), `query($o: String) { impersonationSessions(orgRef: $o) { items { ${BOTH} } } }`, { o: org.id });
    expect(listed.errors).toEqual([]);
    expect(listed.data.impersonationSessions.items.length).toBeGreaterThan(0);
    for (const item of listed.data.impersonationSessions.items) expect(item.targetUser).toMatchObject({ name: target.handle, email: `${target.handle}@x.io` });
  });

  it('list: a platform admin lists unscoped and reads names; a former member is refused the list', async () => {
    await start();
    const all = await ask(asUser(platformAdmin, ['ADMIN']), `query { impersonationSessions { items { ${BOTH} } } }`);
    expect(all.errors).toEqual([]);
    for (const item of all.data.impersonationSessions.items) expect(item.adminUser.name).toBe(admin.handle);
    await leave(admin.id);
    expect((await ask(asUser(admin), `query($o: String) { impersonationSessions(orgRef: $o) { items { id } } }`, { o: org.id })).errors).toEqual(['Forbidden']);
  });

  it('self-stop under the impersonation token: the target who left reads the admin as identity only, and themselves in full', async () => {
    const { token } = await start();
    const ctx = { db, ...(await credentialContextOf({ headers: { authorization: `Bearer ${token}` } } as unknown as Request, db)) } as Context;
    await leave(target.id);
    const { data, errors } = await ask(ctx, `mutation { stopImpersonation { ${BOTH} } }`);
    expect(errors).toEqual([]);
    expect(data.stopImpersonation.adminUser).toEqual(HIDDEN(admin));
    expect(data.stopImpersonation.targetUser).toEqual(expect.objectContaining({ name: target.handle, email: `${target.handle}@x.io` }));
  });
});
