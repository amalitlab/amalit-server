/**
 * hadron-internal#101 (hrn:node:hadronmemory.com:specs:cor:acl:010:01): `startChat` with no acting user in a user-owned App
 * is refused BAD_USER_INPUT; organization Apps and identified users are unchanged.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;

const REFUSAL = {
  message: 'A user-owned App has no anonymous chats; pass userId for a user of this App.',
  extensions: { code: 'BAD_USER_INPUT' },
};

let org: { id: string; urn: string };
let admin: { id: string };
let owner: { id: string; handle: string };

async function seedConversations(systemMemoryId: string) {
  for (const n of [
    { loc: 'conversations:research', name: 'research', data: { stageOrder: ['scope'], isSetup: false } },
    { loc: 'conversations:research:scope', name: 'scope', data: { promptRef: 'prompts:research:scope' } },
    { loc: 'prompts:research', name: 'research' },
    { loc: 'prompts:research:scope', name: 'scope', content: 'Scope the research.' },
  ]) {
    await db.node.create({ data: {
      id: generateId(), memoryId: systemMemoryId, loc: n.loc, name: n.name, nodeType: 'system',
      data: ((n as { data?: object }).data ?? null) as never, content: (n as { content?: string }).content ?? null,
    } });
  }
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org101', urn: `org101-${generateId().slice(-6)}` } });
  admin = await db.user.create({ data: { githubId: 101_001, githubUsername: 'admin101', roles: ['ADMIN'] as never } });
  owner = await db.user.create({ data: { githubId: 101_002, githubUsername: 'owner101', handle: `own101-${generateId().slice(-6)}`, roles: ['READER'] as never } }) as never;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});

/** A user-owned or organization App that installs one Agent: the App owner's own, or an organization's. */
async function appWithAgent(appKind: 'user' | 'org', agentKind: 'own' | 'org-agent') {
  const created = agentKind === 'own'
    ? await M.createAgent({}, { name: `own-agent-${generateId().slice(-6)}`, visibility: 'PERSONAL' }, { db, roles: ['READER'], userId: owner.id } as Context)
    : await M.createAgent({}, { orgRef: org.id, name: `pub-agent-${generateId().slice(-6)}`, visibility: 'PUBLIC' }, { db, roles: ['ADMIN'], userId: admin.id } as Context);
  await seedConversations(created.systemMemoryId!);
  await serveEveryAgent(db);
  const slug = `app-${generateId().slice(-6)}`;
  const app = await db.app.create({ data: {
    id: generateId(), name: slug, createUserPermission: 'IMPLICIT',
    ...(appKind === 'user' ? { urn: `${owner.handle}:${slug}`, ownerUserId: owner.id } : { urn: `${org.urn}:${slug}`, organizationId: org.id }),
    appAgents: { create: { agentId: created.id } },
  } as never });
  // A user-owned App serves another owner's Agent only while its owner is licensed for it.
  if (appKind === 'user' && agentKind === 'org-agent') {
    await db.agentSubscription.create({ data: { userId: owner.id, agentId: created.id, activatedAt: new Date() } });
  }
  return { app, agentId: created.id as string, key: { db, appId: app.id, roles: [] } as unknown as Context };
}

/** An app-class memory of the App, stamped with the Agent. */
async function appMemory(appId: string, agentId: string) {
  const agent = await db.agent.findUniqueOrThrow({ where: { id: agentId }, select: { organizationId: true } });
  return db.memory.create({ data: {
    id: generateId(), urn: `${owner.handle}:mem-${generateId().slice(-8)}`, name: 'app memory', class: 'app', appId,
    userMemoryOfAgentId: agentId,
    ...(agent.organizationId ? { organizationId: agent.organizationId } : { ownerUserId: owner.id }),
  } as never });
}

async function sessionKey(appId: string, agentId: string, userId: string | null): Promise<Context> {
  const memory = await appMemory(appId, agentId);
  const session = await db.session.create({ data: {
    id: generateId(), appId, userId, agentId, memoryId: memory.id, type: 'CHATBOT', startedAt: new Date(),
  } as never });
  return { db, appId, sessionId: session.id, roles: [] } as unknown as Context;
}

const writes = async () => ({
  memories: await db.memory.count(), nodes: await db.node.count(),
  subscriptions: await db.agentSubscription.count(), sessions: await db.session.count(),
  users: await db.user.count(), appMembers: await db.appMember.count(),
});

async function refusedWithoutWrites(start: () => Promise<unknown>) {
  const before = await writes();
  await expect(start()).rejects.toMatchObject(REFUSAL);
  expect(await writes()).toEqual(before);
}

describe('hadron-internal#101 a start with no acting user is refused', () => {
  it('refuses a start with no acting user: case 1', async () => {
    const { agentId, key } = await appWithAgent('user', 'own');
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId }, key));
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId, scope: 'shared' }, key));
  });

  it('refuses a start with no acting user: case 2', async () => {
    const { app, agentId } = await appWithAgent('user', 'org-agent');
    const ctx = await sessionKey(app.id, agentId, null);
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId }, ctx));
  });

  it('refuses a start with no acting user: case 3', async () => {
    const { app, agentId, key } = await appWithAgent('user', 'org-agent');
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId }, key));
    const ctx = await sessionKey(app.id, agentId, null);
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId }, ctx));
  });

  it('refuses a start with no acting user: case 4', async () => {
    const { app, agentId, key } = await appWithAgent('user', 'org-agent');
    const memory = await appMemory(app.id, agentId);
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId, memoryRef: memory.id }, key));
  });
});

describe('hadron-internal#101 controls: no admitted caller loses access', () => {
  it('an identified end user of a user-owned App still chats (session bound to them)', async () => {
    const { app, agentId } = await appWithAgent('user', 'org-agent');
    const endUser = await db.user.create({ data: { githubId: 101_010, githubUsername: 'end101', roles: ['READER'] as never } });
    await db.appMember.create({ data: { appId: app.id, userId: endUser.id, role: 'member' } });
    const ctx = await sessionKey(app.id, agentId, endUser.id);
    await expect(M.startChat(null, { agentRef: agentId }, ctx)).resolves.toMatchObject({ chatId: expect.stringMatching(/^chats:/) });
    await expect(M.startChat(null, { agentRef: agentId, userId: endUser.id }, ctx)).resolves.toMatchObject({ chatId: expect.stringMatching(/^chats:/) });
  });

  it('the signed-in owner of a user-owned App still chats', async () => {
    const { app, agentId } = await appWithAgent('user', 'org-agent');
    await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'owner' } });
    await expect(M.startChat(null, { agentRef: agentId, appRef: app.id }, { db, roles: ['READER'], userId: owner.id } as Context))
      .resolves.toMatchObject({ chatId: expect.stringMatching(/^chats:/) });
  });

  it('an organization App keeps its userless session chat', async () => {
    const { app, agentId } = await appWithAgent('org', 'org-agent');
    const ctx = await sessionKey(app.id, agentId, null);
    await expect(M.startChat(null, { agentRef: agentId }, ctx)).resolves.toMatchObject({ chatId: expect.stringMatching(/^chats:/) });
  });
});
