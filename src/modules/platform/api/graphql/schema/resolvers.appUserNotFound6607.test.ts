/**
 * #6607: `startAgentSession` and `linkMemoryToUser` refuse a missing App end user with the typed USER_NOT_FOUND (cor:api:260:01),
 * not a plain Error that the boundary turns into INTERNAL_SERVER_ERROR. One code and message per policy for every kind of miss
 * (cor:api:140:01/:02); EXPLICIT and DENY differ only in their advice; the supplied external id is never echoed; a refused call
 * writes nothing; the check order is unchanged.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const SECRET_ID = 'probe-user-6607@example.test';
let org: { id: string; urn: string };
let appId: string;
let key: Context;
let agentId: string;
let otherAppId: string;

type Policy = 'EXPLICIT' | 'DENY';

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'unf6607', urn: `unf6607-${generateId().slice(-6)}` } });
  const { app, appKey } = await createDbAppWithKey(db, 'unf-app', org.id);
  const { app: other } = await createDbAppWithKey(db, 'unf-other', org.id);
  appId = app.id; otherAppId = other.id;
  const agent = await db.agent.create({ data: { id: generateId(), name: 'a', urn: `${org.urn}:a`, organizationId: org.id, visibility: 'PUBLIC' } as never });
  agentId = agent.id;
  await createDbAppAgent(db, app.id, agent.id);
  key = { db, appId: app.id, appKeyId: appKey.id, roles: [] };
});

const counts = async () => ({
  users: await db.user.count(), subs: await db.agentSubscription.count(),
  memories: await db.memory.count(), sessions: await db.session.count(),
});

async function refusal(fn: () => Promise<unknown>) {
  try { await fn(); } catch (e) { return e as { message: string; extensions?: Record<string, unknown> }; }
  throw new Error('expected a refusal');
}

const setPolicy = (p: Policy | 'IMPLICIT') => db.app.update({ where: { id: appId }, data: { createUserPermission: p } });
const start = (externalUserId: string) => resolvers.Mutation.startAgentSession(null, { agentRef: agentId, externalUserId }, key);

describe('#6607 startAgentSession: typed USER_NOT_FOUND', () => {
  it.each(['EXPLICIT', 'DENY'] as const)('%s: every kind of miss answers one code and one message, with no echo and no writes', async policy => {
    await setPolicy(policy);
    // A deleted end user of this App, an end user of another App, and a Hadron account whose handle/email is the supplied value.
    await db.user.create({ data: { externalAppId: appId, externalId: 'deleted-6607', identityProvider: 'APP', handle: `h-${generateId().slice(-8)}`, createdBy: appId, deletedAt: new Date() } as never });
    await db.user.create({ data: { externalAppId: otherAppId, externalId: 'foreign-6607', identityProvider: 'APP', handle: `h-${generateId().slice(-8)}`, createdBy: otherAppId } as never });
    await db.user.create({ data: { handle: 'acct-6607', email: 'acct-6607@example.test', identityProvider: 'LOCAL' } as never });
    const before = await counts();
    const answers = [];
    for (const id of ['never-used-6607', 'deleted-6607', 'foreign-6607', 'acct-6607', 'acct-6607@example.test', SECRET_ID]) {
      const e = await refusal(() => start(id));
      expect(e.extensions?.code).toBe('USER_NOT_FOUND');
      expect(JSON.stringify(e.extensions)).not.toContain(id);
      expect(e.message).not.toContain(id);
      answers.push({ code: e.extensions?.code, message: e.message });
    }
    expect(new Set(answers.map(a => a.message)).size).toBe(1);
    expect(await counts()).toEqual(before);
  });

  it('advice differs by policy: EXPLICIT names createAppUser, DENY never does', async () => {
    await setPolicy('EXPLICIT');
    const explicit = await refusal(() => start('x-6607'));
    expect(explicit.message).toContain('createAppUser');
    expect(explicit.message).toMatch(/implicit/i);
    await setPolicy('DENY');
    const deny = await refusal(() => start('x-6607'));
    expect(deny.message).not.toContain('createAppUser');
    expect(deny.message).toMatch(/does not create users/i);
    expect(deny.extensions?.code).toBe('USER_NOT_FOUND');
  });

  it('check order unchanged: an uninstalled Agent is FORBIDDEN before the user lookup', async () => {
    await setPolicy('EXPLICIT');
    const stranger = await db.agent.create({ data: { id: generateId(), name: 's', urn: `${org.urn}:s`, organizationId: org.id, visibility: 'PUBLIC' } as never });
    const e = await refusal(() => resolvers.Mutation.startAgentSession(null, { agentRef: stranger.id, externalUserId: 'x-6607' }, key));
    expect(e.extensions?.code).toBe('FORBIDDEN');
  });

  it('IMPLICIT and a pre-created user still succeed', async () => {
    await setPolicy('IMPLICIT');
    await expect(start('implicit-6607')).resolves.toMatchObject({ id: expect.any(String) });
    await setPolicy('EXPLICIT');
    await db.user.create({ data: { externalAppId: appId, externalId: 'pre-6607', identityProvider: 'APP', handle: `h-${generateId().slice(-8)}`, createdBy: appId } as never });
    await expect(start('pre-6607')).resolves.toMatchObject({ id: expect.any(String) });
  });
});

describe('#6607 linkMemoryToUser: typed USER_NOT_FOUND under DENY', () => {
  async function anonMemory() {
    const session = await resolvers.Mutation.startAgentSession(null, { agentRef: agentId }, key);
    return session.memoryId!;
  }

  it('DENY: typed code, DENY advice, no echo, no writes', async () => {
    await setPolicy('DENY');
    const memoryRef = await anonMemory();
    const before = await counts();
    const memBefore = await db.memory.findUniqueOrThrow({ where: { id: memoryRef } });
    const e = await refusal(() => resolvers.Mutation.linkMemoryToUser(null, { memoryRef, externalUserId: SECRET_ID }, key));
    expect(e.extensions?.code).toBe('USER_NOT_FOUND');
    expect(e.message).not.toContain(SECRET_ID);
    expect(JSON.stringify(e.extensions)).not.toContain(SECRET_ID);
    expect(e.message).not.toContain('createAppUser');
    expect(e.message).toMatch(/does not create users/i);
    expect(await counts()).toEqual(before);
    expect(await db.memory.findUniqueOrThrow({ where: { id: memoryRef } })).toEqual(memBefore);
  });

  it('DENY: the same message for another App\'s user as for a never-used id', async () => {
    await setPolicy('DENY');
    await db.user.create({ data: { externalAppId: otherAppId, externalId: 'foreign-6607', identityProvider: 'APP', handle: `h-${generateId().slice(-8)}`, createdBy: otherAppId } as never });
    const memoryRef = await anonMemory();
    const a = await refusal(() => resolvers.Mutation.linkMemoryToUser(null, { memoryRef, externalUserId: 'foreign-6607' }, key));
    const b = await refusal(() => resolvers.Mutation.linkMemoryToUser(null, { memoryRef, externalUserId: 'never-6607' }, key));
    expect(a.message).toBe(b.message);
  });

  it('EXPLICIT keeps its present behaviour: the missing user is created and the memory linked', async () => {
    await setPolicy('EXPLICIT');
    const memoryRef = await anonMemory();
    await resolvers.Mutation.linkMemoryToUser(null, { memoryRef, externalUserId: 'created-6607' }, key);
    expect(await db.user.count({ where: { externalAppId: appId, externalId: 'created-6607' } })).toBe(1);
  });
});
