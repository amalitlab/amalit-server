import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeAll(() => server.start());
afterAll(() => server.stop());
const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra });
let person: { id: string }, stranger: { id: string }, admin: { id: string };
let first: { id: string; urn: string }, second: { id: string; urn: string };
const user = () => db.user.create({ data: { githubUsername: `u-${generateId()}` } });
const org = () => db.organization.create({ data: { name: 'Membership test', urn: `org-${generateId()}.example` } });
const member = (userId: string, organizationId: string, role: 'READER' | 'ADMIN' | 'OWNER') => db.orgMember.create({ data: { userId, organizationId, role } });
async function read(c: Context, me = false) {
  const query = me ? '{ me { organizationMemberships { organization { id name } role } } }' : 'query($ref: ID!) { user(ref: $ref) { organizationMemberships { organization { id name } role } } }';
  const result = await server.executeOperation({ query, variables: { ref: person.id } }, { contextValue: c });
  if (result.body.kind !== 'single') throw Error('Expected single response');
  expect(result.body.singleResult.errors).toBeUndefined();
  return (result.body.singleResult.data as any)[me ? 'me' : 'user'].organizationMemberships;
}
beforeEach(async () => {
  await cleanDb(db);
  [person, stranger, admin] = await Promise.all([user(), user(), user()]);
  [first, second] = await Promise.all([org(), org()]);
  await member(person.id, first.id, 'READER');
  await member(person.id, second.id, 'ADMIN');
  await member(admin.id, first.id, 'ADMIN');
});
it('lists live organizations and roles in creation order for self and platform ADMIN and OWNER', async () => {
  const expected = [{ organization: { id: first.id, name: 'Membership test' }, role: 'READER' }, { organization: { id: second.id, name: 'Membership test' }, role: 'ADMIN' }];
  expect(await read(ctx(person.id), true)).toEqual(expected);
  for (const role of ['ADMIN', 'OWNER'] as const) expect(await read(ctx(stranger.id, { roles: [role] }))).toEqual(expected);
});
it('withholds the list from strangers and shared-org admins', async () => {
  // Query.user conceals non-shared users before the field is reached; exercise
  // the field independently for a User reached through another relation.
  expect(await (resolvers as any).User.organizationMemberships(person, {}, ctx(stranger.id))).toEqual([]);
  expect(await read(ctx(admin.id))).toEqual([]);
  const result = await server.executeOperation({ query: 'query($ref: ID!) { organization(ref: $ref) { members { user { id } role } } }', variables: { ref: first.id } }, { contextValue: ctx(admin.id) });
  if (result.body.kind !== 'single') throw Error('Expected single response');
  expect(result.body.singleResult.errors).toBeUndefined();
  expect((result.body.singleResult.data as any).organization.members).toContainEqual({ user: { id: person.id }, role: 'READER' });
});
it('preserves direct organization nested visibility for the person and platform admin', async () => {
  const query = 'query($org: ID!) { me { organizationMemberships { organization { id policy members { user { id } role } } } } organization(ref: $org) { id policy members { user { id } role } } }';
  for (const c of [ctx(person.id), ctx(stranger.id, { roles: ['ADMIN'] })]) {
    // The admin reads the target through user(ref:), not their own memberships.
    const source = c.userId === person.id ? query : 'query($org: ID!, $person: ID!) { user(ref: $person) { organizationMemberships { organization { id policy members { user { id } role } } } } organization(ref: $org) { id policy members { user { id } role } } }';
    const result = await server.executeOperation({ query: source, variables: { org: first.id, person: person.id } }, { contextValue: c });
    if (result.body.kind !== 'single') throw Error('Expected single response');
    expect(result.body.singleResult.errors).toBeUndefined();
    const data = result.body.singleResult.data as any;
    const rows = (data.me ?? data.user).organizationMemberships;
    const nested = rows.find((m: any) => m.organization.id === first.id).organization;
    const sort = (o: any) => ({ ...o, members: [...o.members].sort((a: any, b: any) => a.user.id.localeCompare(b.user.id)) });
    expect(sort(nested)).toEqual(sort(data.organization));
  }
});
it('excludes removed memberships and deleted organizations', async () => {
  await db.orgMember.update({ where: { organizationId_userId: { organizationId: first.id, userId: person.id } }, data: { deletedAt: new Date() } });
  expect((await read(ctx(person.id), true)).map((m: any) => m.organization.id)).toEqual([second.id]);
  await db.organization.update({ where: { id: second.id }, data: { deletedAt: new Date() } });
  expect(await read(ctx(person.id), true)).toEqual([]);
});
it('withholds from impersonation, app keys, userless keys, runs and refused bindings', async () => {
  const imp = { sessionId: 'imp', actorUserId: admin.id, orgId: first.id, expiresAt: new Date(Date.now() + 60000) };
  for (const c of [ctx(person.id, { impersonation: imp }), ctx(person.id, { appKeyId: 'key', appId: 'app' }), ctx(undefined, { appKeyId: 'key', appId: 'app' }), ctx(person.id, { clientId: 'run:synthetic' }), ctx(person.id, { sessionBindingRefused: true })]) {
    // Invoke the field directly so user query authorization cannot mask an unsafe field gate.
    expect(await (resolvers as any).User.organizationMemberships(person, {}, c)).toEqual([]);
  }
});
it('withholds from a worker-bound session but admits a personal selected-App context', async () => {
  const agent = await db.agent.create({ data: { organizationId: first.id, name: 'agent', urn: `${first.urn}:agent` } });
  const app = await db.app.create({ data: { organizationId: first.id, name: 'app', urn: `${first.urn}:app` } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Bound', slug: 'bound', heldByUserId: person.id } });
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: person.id, tool: 'vitest' } });
  expect(await read(ctx(person.id, { sessionId: session.id, appId: app.id }), true)).toEqual([]);
  expect(await read(ctx(person.id, { appId: app.id }), true)).toHaveLength(2);
});
