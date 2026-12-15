/**
 * #956 (QJJ = B, Holger 2026-12-15): `ownerUserId: ID` on Agent, App and Memory, the owner's user id for a person-owned item,
 * null for an organization's, shown only to a caller who passes THAT item's own read gate (no resolved User, no handle).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, type GraphQLObjectType } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';


const context = (userId?: string, extra: object = {}) => ({ db, userId, roles: [], ...extra }) as Context;
const field = (type: 'Agent' | 'App' | 'Memory', row: { id: string }, ctx: Context) =>
  (resolvers[type] as any).ownerUserId(row, {}, ctx) as Promise<string | null> | string | null;

let org: any, alice: any, bob: any, carol: any, orgMember: any, platform: any;
let userAgent: any, orgAgent: any, userApp: any, orgApp: any, userMemory: any, orgMemory: any, publicMemory: any, personalMemory: any;

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'o956', urn: 'o956' } });
  const user = (name: string, roles: string[] = []) => db.user.create({ data: { id: generateId(), name, roles } as any });
  [alice, bob, carol, orgMember, platform] = await Promise.all([user('alice'), user('bob'), user('carol'), user('member'), user('platform', ['ADMIN'])]);
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgMember.id, role: 'READER' } });
  userAgent = await db.agent.create({ data: { id: generateId(), name: 'ua', urn: 'alice:ua', ownerUserId: alice.id, visibility: 'PERSONAL' } as any });
  orgAgent = await db.agent.create({ data: { id: generateId(), name: 'oa', urn: 'o956:oa', organizationId: org.id } as any });
  userApp = await db.app.create({ data: { id: generateId(), name: 'uapp', urn: 'alice:uapp', ownerUserId: alice.id } });
  orgApp = await db.app.create({ data: { id: generateId(), name: 'oapp', urn: 'o956:oapp', organizationId: org.id } });
  const mem = (name: string, extra: object) => db.memory.create({ data: { id: generateId(), name, urn: `alice:${name}`, ...extra } as any });
  userMemory = await mem('knowledge', { class: 'knowledge', ownerUserId: alice.id });
  publicMemory = await mem('open', { class: 'knowledge', ownerUserId: alice.id, visibility: 'PUBLIC' });
  personalMemory = await mem('mine', { class: 'personal', ownerUserId: alice.id, userId: alice.id });
  orgMemory = await db.memory.create({ data: { id: generateId(), name: 'om', urn: 'o956:om', class: 'knowledge', organizationId: org.id } as any });
});

describe('#956 ownerUserId on Agent, App and Memory', () => {
  it('is a nullable ID on each of the three types', () => {
    const schema = buildSchema(typeDefs);
    for (const type of ['Agent', 'App', 'Memory']) expect(String((schema.getType(type) as GraphQLObjectType).getFields().ownerUserId?.type)).toBe('ID');
  });

  it('a person-owned row shows its owner the owner id; an organization-owned row answers null', async () => {
    expect(await field('Agent', userAgent, context(alice.id))).toBe(alice.id);
    expect(await field('App', userApp, context(alice.id))).toBe(alice.id);
    expect(await field('Memory', userMemory, context(alice.id))).toBe(alice.id);
    for (const [type, row] of [['Agent', orgAgent], ['App', orgApp], ['Memory', orgMemory]] as const) {
      expect(await field(type, row, context(orgMember.id))).toBeNull();
      expect(await field(type, row, context(alice.id))).toBeNull();
    }
  });

  it('Memory.ownerUserId is the tenant owner, distinct from Memory.userId (a knowledge memory has no strict owner)', async () => {
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const response = await server.executeOperation({
      query: 'query($k: ID!, $p: ID!) { k: memory(ref: $k) { ownerUserId userId organizationId } p: memory(ref: $p) { ownerUserId userId } }',
      variables: { k: userMemory.id, p: personalMemory.id },
    }, { contextValue: context(alice.id) });
    if (response.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(response.body.singleResult.errors).toBeUndefined();
    expect(response.body.singleResult.data).toEqual({
      k: { ownerUserId: alice.id, userId: null, organizationId: null },
      p: { ownerUserId: alice.id, userId: alice.id },
    });
  });

  it('#949 through the API alone: the owner axis tells an Agent and its system memory apart, in both directions and user against user', async () => {
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const read = async (agentId: string, memoryId: string, ctx: Context) => {
      const response = await server.executeOperation({
        query: 'query($a: ID!, $m: ID!) { agent(ref: $a) { organizationId ownerUserId } memory(ref: $m) { organizationId ownerUserId } }',
        variables: { a: agentId, m: memoryId },
      }, { contextValue: ctx });
      if (response.body.kind !== 'single') throw new Error('unexpected incremental response');
      expect(response.body.singleResult.errors).toBeUndefined();
      const d = response.body.singleResult.data as any;
      return { sameOrg: d.agent.organizationId === d.memory.organizationId, sameUser: d.agent.ownerUserId === d.memory.ownerUserId, d };
    };
    // user-owned Agent with an organization-owned memory, and the reverse: each axis alone shows the mismatch.
    const a = await read(userAgent.id, orgMemory.id, context(alice.id, { roles: ['ADMIN'] }));
    expect(a.sameUser).toBe(false);
    const b = await read(orgAgent.id, userMemory.id, context(alice.id, { roles: ['ADMIN'] }));
    expect(b.sameUser).toBe(false);
    // user against user: both organizationId are null, so only ownerUserId can tell them apart.
    const bobAgent = await db.agent.create({ data: { id: generateId(), name: 'ba', urn: 'bob:ba', ownerUserId: bob.id, visibility: 'PERSONAL' } as any });
    const bobMemory = await db.memory.create({ data: { id: generateId(), name: 'bm', urn: 'bob:bm', class: 'knowledge', ownerUserId: bob.id } as any });
    const same = await read(bobAgent.id, bobMemory.id, context(bob.id));
    expect(same.d).toEqual({ agent: { organizationId: null, ownerUserId: bob.id }, memory: { organizationId: null, ownerUserId: bob.id } });
    expect(same.sameUser).toBe(true);
    // each owner reads their own row: the two reads differ on ownerUserId alone, while both organizationId are null.
    const alicesMemory = await read(userAgent.id, userMemory.id, context(alice.id));
    expect(alicesMemory.d.memory).toEqual({ organizationId: null, ownerUserId: alice.id });
    expect(alicesMemory.d.agent.ownerUserId).not.toBe(same.d.agent.ownerUserId);
  });

  it('a PUBLIC person-owned memory: the id follows the record gate, which today admits its owner alone (spec 047 strict owner)', async () => {
    // Whoever can read a PUBLIC one reads its owner id (QJJ = B); the record gate refuses an outsider the memory itself.
    expect(await field('Memory', publicMemory, context(alice.id))).toBe(alice.id);
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const response = await server.executeOperation({ query: 'query($m: ID!) { memory(ref: $m) { id ownerUserId } }', variables: { m: publicMemory.id } }, { contextValue: context(carol.id) });
    if (response.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect((response.body.singleResult.data as any)?.memory ?? null).toBeNull();
    expect(await field('Memory', publicMemory, context(carol.id))).toBeNull();
  });

  it('a row the caller cannot read answers null, so a nested route never lends the id (the item gate, not the parent route)', async () => {
    expect(await field('Agent', userAgent, context(carol.id))).toBeNull();
    expect(await field('App', userApp, context(carol.id))).toBeNull();
    expect(await field('Memory', userMemory, context(carol.id))).toBeNull();
    expect(await field('Memory', personalMemory, context(carol.id))).toBeNull();
    expect(await field('Agent', userAgent, context(undefined))).toBeNull();
    // the Agent read gate admits a platform admin to a person-owned Agent (requireAgentAccess), so the id follows it: no gate of its own.
    expect(await field('Agent', userAgent, context(platform.id, { roles: ['ADMIN'] }))).toBe(alice.id);
    expect(await field('Memory', userMemory, context(platform.id, { roles: ['ADMIN'] }))).toBeNull();
  });

  it('a deleted row answers null', async () => {
    await db.app.update({ where: { id: userApp.id }, data: { deletedAt: new Date() } });
    expect(await field('App', { ...userApp, deletedAt: new Date() }, context(alice.id))).toBeNull();
  });

  it('a plain member of a person-owned App reads its owner id (the member projection gains it, QJJ = B)', async () => {
    await createDbAppMember(db, userApp.id, bob.id, 'member');
    expect(await field('App', userApp, context(bob.id))).toBe(alice.id);
    expect(await field('App', userApp, context(carol.id))).toBeNull();
  });

  it('an impersonated session reads none of the target person\'s items', async () => {
    const ctx = context(alice.id, { impersonation: { orgId: org.id } });
    expect(await field('Agent', userAgent, ctx)).toBeNull();
    expect(await field('App', userApp, ctx)).toBeNull();
    expect(await field('Memory', userMemory, ctx)).toBeNull();
  });

  it('an App key reads the id of its own person-owned App and of nothing else', async () => {
    await createDbAppAgent(db, userApp.id, userAgent.id);
    expect(await field('App', userApp, context(undefined, { appId: userApp.id }))).toBe(alice.id);
    expect(await field('App', { ...userApp, id: (await db.app.create({ data: { id: generateId(), name: 'x', urn: 'bob:x', ownerUserId: bob.id } })).id, ownerUserId: bob.id }, context(undefined, { appId: userApp.id }))).toBeNull();
  });
});
