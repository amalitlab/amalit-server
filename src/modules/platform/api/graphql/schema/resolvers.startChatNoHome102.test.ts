/**
 * hadron-internal#102: a `startChat` that finds no chat home is refused BAD_USER_INPUT. Who is admitted and the
 * message text are unchanged.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;

const REFUSAL = { message: 'No target memory available for this chat', extensions: { code: 'BAD_USER_INPUT' } };

let org: { id: string; urn: string };
let agentId: string;
let systemMemoryId: string;
let appId: string;

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org102', urn: `org102-${generateId().slice(-6)}` } });
  const admin = await db.user.create({ data: { githubId: 102_001, githubUsername: 'admin102', roles: ['ADMIN'] as never } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'agent102', visibility: 'PUBLIC' }, { db, roles: ['ADMIN'], userId: admin.id } as Context);
  agentId = agent.id;
  systemMemoryId = agent.systemMemoryId!;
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
  await serveEveryAgent(db);
  appId = (await db.app.create({ data: {
    id: generateId(), name: 'ordinary', urn: `${org.urn}:ordinary`, organizationId: org.id, createUserPermission: 'IMPLICIT',
    appAgents: { create: { agentId } },
  } })).id;
});

const appKey = (sessionId?: string) => ({ db, appId, roles: [], ...(sessionId ? { sessionId } : {}) }) as unknown as Context;

async function userlessSessionKey(memoryId: string) {
  const session = await db.session.create({ data: {
    id: generateId(), appId, userId: null, agentId, memoryId, type: 'CHATBOT', startedAt: new Date(),
  } });
  return appKey(session.id);
}

const writes = async () => ({
  memories: await db.memory.count(), nodes: await db.node.count(),
  subscriptions: await db.agentSubscription.count(), sessions: await db.session.count(),
});

async function refusedWithoutWrites(start: () => Promise<unknown>) {
  const before = await writes();
  await expect(start()).rejects.toMatchObject(REFUSAL);
  expect(await writes()).toEqual(before);
}

describe('hadron-internal#102 a start with no chat home is refused typed', () => {
  it('a pure App key of an organization App, no userId and no session', async () => {
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId }, appKey()));
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId, scope: 'private' }, appKey()));
  });

  it('a userless session whose memory is outside its reach', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'other102', urn: `other102-${generateId().slice(-6)}` } });
    const foreign = await db.memory.create({ data: {
      id: generateId(), organizationId: other.id, urn: `${other.urn}:foreign`, name: 'foreign', class: 'knowledge',
    } });
    const ctx = await userlessSessionKey(foreign.id);
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId }, ctx));
  });

  it("a userless session whose memory is an Agent's own system memory", async () => {
    const ctx = await userlessSessionKey(systemMemoryId);
    await refusedWithoutWrites(() => M.startChat(null, { agentRef: agentId }, ctx));
  });

  // A private start by a pure App key finds a home only through a session, so the identified-user controls are a
  // session bound to that user, and a shared start for that user.
  it('control: the same App with an identified end user still starts a chat', async () => {
    const endUser = await db.user.create({ data: { githubId: 102_010, githubUsername: 'end102', roles: ['READER'] as never } });
    await db.appMember.create({ data: { appId, userId: endUser.id, role: 'member' } });
    await expect(M.startChat(null, { agentRef: agentId, userId: endUser.id, scope: 'shared' }, appKey()))
      .resolves.toMatchObject({ chatId: expect.stringMatching(/^chats:/) });
    const home = await db.memory.create({ data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:end-user-home`, name: 'end user home',
      class: 'personal', userId: endUser.id, appId, userMemoryOfAgentId: agentId,
    } });
    const session = await db.session.create({ data: {
      id: generateId(), appId, userId: endUser.id, agentId, memoryId: home.id, type: 'CHATBOT', startedAt: new Date(),
    } });
    await expect(M.startChat(null, { agentRef: agentId }, appKey(session.id)))
      .resolves.toMatchObject({ chatId: expect.stringMatching(/^chats:/) });
  });

  // The second site, inside the transaction, is not reachable by a userless caller from outside: the first one
  // answers before it. So the pin is on the source: one helper, used by both sites.
  it('both no-home sites throw through the one typed helper', () => {
    const source = readFileSync(new URL('./resolvers.mutation.chat.ts', import.meta.url), 'utf8');
    expect(source.match(/throw noChatHomeError\(\);/g)).toHaveLength(2);
    expect(source.match(/No target memory available for this chat/g)).toHaveLength(1);
  });
});
