/**
 * #6607: `startAgentSession` and `linkMemoryToUser` refuse a missing App end user with the typed USER_NOT_FOUND (cor:api:260:01),
 * not a plain Error that the boundary turns into INTERNAL_SERVER_ERROR. One code and message per policy for every kind of miss
 * (cor:api:140:01/:02); EXPLICIT and DENY differ only in their advice; the supplied external id is never echoed; a refused call
 * writes nothing; the check order is unchanged.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { requestOperationKeyStorage } from '../../../../../shared/lib/requestOperationKey.js';
import { parseDataKey } from '../../../../../shared/lib/crypto.js';

const SECRET_ID = 'probe-user-6607@example.test';
let org: { id: string; urn: string };
let appId: string;
let key: Context;
let agentId: string;
let otherAppId: string;
let otherAppKey: Context;

type Policy = 'EXPLICIT' | 'DENY';
type Refusal = { message: string; extensions?: Record<string, unknown> };

const server = new ApolloServer<Context>({ typeDefs: typeDefs as never, resolvers: resolvers as never, formatError: formatGraphQLError });
beforeAll(() => server.start());
afterAll(() => server.stop());

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'unf6607', urn: `unf6607-${generateId().slice(-6)}` } });
  const { app, appKey } = await createDbAppWithKey(db, 'unf-app', org.id);
  const { app: other, appKey: otherKey } = await createDbAppWithKey(db, 'unf-other', org.id);
  appId = app.id; otherAppId = other.id;
  const agent = await db.agent.create({ data: { id: generateId(), name: 'a', urn: `${org.urn}:a`, organizationId: org.id, visibility: 'PUBLIC' } });
  agentId = agent.id;
  await createDbAppAgent(db, app.id, agent.id);
  key = { workerCredential: null, db, appId: app.id, appKeyId: appKey.id, roles: [] };
  otherAppKey = { workerCredential: null, db, appId: other.id, appKeyId: otherKey.id, roles: [] };
});

const counts = async () => ({
  users: await db.user.count(), subs: await db.agentSubscription.count(),
  memories: await db.memory.count(), sessions: await db.session.count(),
});

async function refusal(fn: () => Promise<unknown>): Promise<Refusal> {
  try { await fn(); } catch (e) { return e as Refusal; }
  throw new Error('expected a refusal');
}

const setPolicy = (p: Policy | 'IMPLICIT') => db.app.update({ where: { id: appId }, data: { createUserPermission: p } });
const start = (externalUserId: string, ctx: Context = key) => resolvers.Mutation.startAgentSession(null, { agentRef: agentId, externalUserId }, ctx);
const appUser = (forApp: string, externalId: string, extra: { deletedAt?: Date } = {}) => db.user.create({
  data: { externalAppId: forApp, externalId, identityProvider: 'APP', handle: `h-${generateId().slice(-8)}`, createdBy: forApp, ...extra },
});

/**
 * Every kind of miss for `key`'s App (acceptance 1): never used, a deleted end user of this App, an end user of another App
 * (by its external id AND its internal id), a live end user of this App by its INTERNAL id (not an external id), and an Amalit
 * account by id, handle and email. Returns the supplied values.
 */
async function missTable() {
  await appUser(appId, 'deleted-6607', { deletedAt: new Date() });
  const foreign = await appUser(otherAppId, 'foreign-6607');
  const own = await appUser(appId, 'own-6607');
  const account = await db.user.create({ data: { handle: 'acct-6607', email: 'acct-6607@example.test', identityProvider: 'EMAIL' } });
  return ['never-used-6607', 'deleted-6607', 'foreign-6607', foreign.id, own.id, account.id, 'acct-6607', 'acct-6607@example.test', SECRET_ID];
}

/** The refusal each door gives for one supplied value. */
type Door = { name: string; policies: readonly Policy[]; refuse: (externalUserId: string) => Promise<Refusal> };
async function doors(): Promise<Door[]> {
  // One anonymous memory for the link door, made BEFORE a test takes its write counts, so a refused call is the only thing counted after.
  const session = await resolvers.Mutation.startAgentSession(null, { agentRef: agentId }, key);
  return [
    { name: 'startAgentSession', policies: ['EXPLICIT', 'DENY'], refuse: id => refusal(() => start(id)) },
    {
      name: 'linkMemoryToUser', policies: ['DENY'],
      refuse: id => refusal(() => resolvers.Mutation.linkMemoryToUser(null, { memoryRef: session.memoryId!, externalUserId: id }, key)),
    },
  ];
}

describe('#6607 both doors: every kind of miss answers one code, one message and one extensions object', () => {
  it.each([['startAgentSession', 'EXPLICIT'], ['startAgentSession', 'DENY'], ['linkMemoryToUser', 'DENY']] as const)('%s under %s', async (name, policy) => {
    await setPolicy(policy);
    const door = (await doors()).find(d => d.name === name)!;
    const supplied = await missTable();
    const before = await counts();
    const memoryBefore = await db.memory.findMany({ orderBy: { id: 'asc' } });
    const answers: Array<{ message: string; extensions: unknown }> = [];
    for (const id of supplied) {
      const e = await door.refuse(id);
      expect(e.extensions?.code).toBe('USER_NOT_FOUND');
      expect(JSON.stringify(e.extensions)).not.toContain(id);
      expect(e.message).not.toContain(id);
      answers.push({ message: e.message, extensions: e.extensions });
    }
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect(await counts()).toEqual(before);
    expect(await db.memory.findMany({ orderBy: { id: 'asc' } })).toEqual(memoryBefore);
  });

  it('advice differs by policy: EXPLICIT names createAppUser and an App manager, DENY never does', async () => {
    await setPolicy('EXPLICIT');
    const explicit = await refusal(() => start('x-6607'));
    expect(explicit.message).toContain('createAppUser');
    expect(explicit.message).toMatch(/implicit/i);
    expect(explicit.message).toMatch(/an App manager/);
    await setPolicy('DENY');
    const deny = await refusal(() => start('x-6607'));
    expect(deny.message).not.toContain('createAppUser');
    expect(deny.message).toMatch(/does not create users/i);
    expect(deny.extensions?.code).toBe('USER_NOT_FOUND');
  });

  it('linkMemoryToUser gives startAgentSession\'s DENY answer, word for word', async () => {
    await setPolicy('DENY');
    const [startDoor, linkDoor] = await doors();
    const a = await startDoor!.refuse('x-6607');
    const b = await linkDoor!.refuse('x-6607');
    expect(b).toEqual(a);
  });
});

describe('#6607 check order: the earlier gates answer before the user lookup, for an unknown user, and write nothing', () => {
  const unknown = 'unknown-6607';

  it('startAgentSession: no App key is FORBIDDEN', async () => {
    await setPolicy('EXPLICIT');
    const e = await refusal(() => start(unknown, { db, roles: [] } as never));
    expect(e.extensions?.code).toBe('FORBIDDEN');
  });

  it('startAgentSession: an uninstalled Agent is FORBIDDEN', async () => {
    await setPolicy('EXPLICIT');
    const stranger = await db.agent.create({ data: { id: generateId(), name: 's', urn: `${org.urn}:s`, organizationId: org.id, visibility: 'PUBLIC' } });
    const before = await counts();
    const e = await refusal(() => resolvers.Mutation.startAgentSession(null, { agentRef: stranger.id, externalUserId: unknown }, key));
    expect(e.extensions?.code).toBe('FORBIDDEN');
    expect(await counts()).toEqual(before);
  });

  it('startAgentSession: the operation-key gate answers first (USER_ID mode refuses a supplied key; SECRET mode requires one)', async () => {
    await setPolicy('EXPLICIT');
    const store = { key: parseDataKey(randomBytes(32).toString('base64')) };
    const supplied = await requestOperationKeyStorage.run(store, () => refusal(() => start(unknown)));
    expect(supplied.extensions?.code).toBe('BAD_UNLOCK_INPUT');
    await db.app.update({ where: { id: appId }, data: { identifyUserMethod: 'SECRET' } });
    const missing = await refusal(() => start(unknown));
    expect(missing.extensions?.code).toBe('BAD_UNLOCK_INPUT');
  });

  it('linkMemoryToUser: no App key is FORBIDDEN, and another App\'s key is refused as before, under DENY', async () => {
    await setPolicy('DENY');
    const session = await resolvers.Mutation.startAgentSession(null, { agentRef: agentId }, key);
    const before = await counts();
    const noKey = await refusal(() => resolvers.Mutation.linkMemoryToUser(null, { memoryRef: session.memoryId!, externalUserId: unknown }, { db, userId: 'u', roles: [] } as never));
    expect(noKey.extensions?.code).toBe('FORBIDDEN');
    // Another App's key may not link this App's anonymous memory: refused by the memory gate, never USER_NOT_FOUND.
    const foreign = await refusal(() => resolvers.Mutation.linkMemoryToUser(null, { memoryRef: session.memoryId!, externalUserId: unknown }, otherAppKey));
    expect(foreign.extensions?.code).not.toBe('USER_NOT_FOUND');
    expect(await counts()).toEqual(before);
  });
});

describe('#6607 paths that must not change', () => {
  it('IMPLICIT and a pre-created user still succeed', async () => {
    await setPolicy('IMPLICIT');
    await expect(start('implicit-6607')).resolves.toMatchObject({ id: expect.any(String) });
    await setPolicy('EXPLICIT');
    await appUser(appId, 'pre-6607');
    await expect(start('pre-6607')).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('linkMemoryToUser under EXPLICIT keeps its present behaviour: the missing user is created and the memory linked', async () => {
    await setPolicy('EXPLICIT');
    const session = await resolvers.Mutation.startAgentSession(null, { agentRef: agentId }, key);
    await resolvers.Mutation.linkMemoryToUser(null, { memoryRef: session.memoryId!, externalUserId: 'created-6607' }, key);
    expect(await db.user.count({ where: { externalAppId: appId, externalId: 'created-6607' } })).toBe(1);
  });
});

describe('#6607 through the GraphQL boundary: the error formatter passes the typed refusal', () => {
  async function run(query: string, variables: Record<string, unknown>) {
    const res = await server.executeOperation({ query, variables }, { contextValue: key });
    const body = (res.body as { singleResult: { errors?: Array<{ message: string; extensions?: Record<string, unknown> }> } }).singleResult;
    return body.errors?.[0];
  }

  it('startAgentSession', async () => {
    await setPolicy('DENY');
    const direct = await refusal(() => start('boundary-6607'));
    const e = await run('mutation($a: ID!, $u: String) { startAgentSession(agentRef: $a, externalUserId: $u) { id } }', { a: agentId, u: 'boundary-6607' });
    expect(e?.extensions?.code).toBe('USER_NOT_FOUND');
    expect(e?.message).toBe(direct.message);
    expect(JSON.stringify(e)).not.toContain('boundary-6607');
  });

  it('linkMemoryToUser', async () => {
    await setPolicy('DENY');
    const session = await resolvers.Mutation.startAgentSession(null, { agentRef: agentId }, key);
    const e = await run('mutation($m: ID!, $u: String!) { linkMemoryToUser(memoryRef: $m, externalUserId: $u) { id } }', { m: session.memoryId, u: 'boundary-6607' });
    expect(e?.extensions?.code).toBe('USER_NOT_FOUND');
    expect(JSON.stringify(e)).not.toContain('boundary-6607');
  });
});
