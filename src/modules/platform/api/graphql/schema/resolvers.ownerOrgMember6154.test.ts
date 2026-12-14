/**
 * #6154 through the real schema: the `ensureAppMember` mutation answers `OWNER_NOT_ORG_MEMBER`, and `createApp`
 * (built as (b)) creates an organization App for a platform admin outside the organization with no owner row,
 * while a live member creator still becomes its owner.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';


const server = new ApolloServer({ typeDefs, resolvers });
afterAll(async () => { await server.stop(); });

const CREATE = `mutation($orgRef: ID, $agentRef: ID!, $name: String!) { createApp(orgRef: $orgRef, agentRef: $agentRef, name: $name) { id } }`;
const ENSURE = `mutation($appRef: ID!, $userRef: ID!, $role: String!) { ensureAppMember(appRef: $appRef, userRef: $userRef, role: $role) { role } }`;

async function run(query: string, variables: Record<string, unknown>, userId: string, roles = ['READER']) {
  const contextValue = { db, roles, userId } as Context;
  const res = await server.executeOperation({ query, variables }, { contextValue });
  return (res.body as { kind: 'single'; singleResult: { data?: any; errors?: any[] } }).singleResult;
}

let org: { id: string };
let admin: { id: string };
let member: { id: string };
let outsider: { id: string };
let platformAdmin: { id: string };
let agent: { id: string };
const user = (handle: string) => db.user.create({ data: { id: generateId(), handle } });
const owners = (appId: string) => db.appMember.findMany({ where: { appId, role: 'owner' }, select: { userId: true } });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'o6154g', urn: 'o6154g.test' } });
  admin = await user('adm6154'); member = await user('mem6154'); outsider = await user('out6154'); platformAdmin = await db.user.create({ data: { id: generateId(), handle: 'pa6154', roles: ['ADMIN'] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: member.id, role: 'CONTRIBUTOR' },
  ] });
  agent = await db.agent.create({ data: {
    id: generateId(), organizationId: org.id, urn: 'o6154g.test:agent', name: 'agent', type: 'CHATBOT', surfaces: ['api'], visibility: 'PUBLIC',
    installationPolicy: { maxMembers: 'unlimited', memberRoles: ['owner', 'guide'] },
  } });
});

describe('#6154 createApp', () => {
  it('a live org member creator becomes the owner', async () => {
    const r = await run(CREATE, { orgRef: org.id, agentRef: agent.id, name: 'A' }, admin.id);
    expect(r.errors).toBeUndefined();
    expect((await owners(r.data.createApp.id)).map((o) => o.userId)).toEqual([admin.id]);
  });

  it('a platform admin outside the organization creates the App with no owner row for them', async () => {
    const r = await run(CREATE, { orgRef: org.id, agentRef: agent.id, name: 'B' }, platformAdmin.id, ['ADMIN']);
    expect(r.errors).toBeUndefined();
    const id = r.data.createApp.id;
    expect(await db.app.findUnique({ where: { id } })).not.toBeNull();
    expect(await owners(id)).toEqual([]);
    expect(await db.appMember.findMany({ where: { appId: id, userId: platformAdmin.id } })).toEqual([]);
  });

  it('any other refusal of the owner row still fails the create', async () => {
    await db.agent.update({ where: { id: agent.id }, data: { installationPolicy: { maxMembers: 0, memberRoles: ['owner', 'guide'] } } });
    const r = await run(CREATE, { orgRef: org.id, agentRef: agent.id, name: 'D' }, admin.id);
    expect(r.errors?.[0]?.message).toMatch(/membership is full/);
    expect(await db.app.count({ where: { organizationId: org.id } })).toBe(0);
  });
});

describe('#6154 ensureAppMember mutation', () => {
  async function app() {
    const r = await run(CREATE, { orgRef: org.id, agentRef: agent.id, name: 'C' }, admin.id);
    return r.data.createApp.id as string;
  }

  it('refuses owner to a non-member with the typed code, and grants it to a live member', async () => {
    const appId = await app();
    const refused = await run(ENSURE, { appRef: appId, userRef: outsider.id, role: 'owner' }, admin.id);
    expect(refused.errors?.[0].extensions.code).toBe('OWNER_NOT_ORG_MEMBER');
    expect(await db.appMember.findMany({ where: { appId, userId: outsider.id } })).toEqual([]);
    const ok = await run(ENSURE, { appRef: appId, userRef: member.id, role: 'owner' }, admin.id);
    expect(ok.errors).toBeUndefined();
    expect(ok.data.ensureAppMember.role).toBe('owner');
  });

  it('a non-member may still be given another role', async () => {
    const appId = await app();
    const r = await run(ENSURE, { appRef: appId, userRef: outsider.id, role: 'guide' }, admin.id);
    expect(r.errors).toBeUndefined();
  });
});
