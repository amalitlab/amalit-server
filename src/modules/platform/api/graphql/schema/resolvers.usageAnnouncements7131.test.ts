/**
 * hadron-server#7131: the five places in `platform` that announce the nodes a request used (`nodesUsed`, then a usage
 * row each) had no test. Each test names one door, drains the usage writes and expects the usage row of the node the
 * door read or wrote, with its type and the caller. Removing the announcement at that door alone turns its test red.
 *
 * The doors: start chat and a user message and the chat summary (`resolvers.mutation.chat.ts`), the chat transcript
 * read (`resolvers.query.chat.ts`) and the render-only `runTask` read (`resolvers.mutation.session.ts`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { drainNodeUsage } from '../../../../../shared/lib/pendingUsageWrites.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';

let org: { id: string; urn: string };
let alice: { id: string };
let admin: { id: string };
let agent: { id: string };
let appId: string;

const ctxFor = (userId: string): Context => ({ workerCredential: null, db, roles: ['READER'], userId });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-7131', urn: 'org-7131' } });
  alice = await db.user.create({ data: { githubId: 7131, githubUsername: 'alice-7131', roles: ['READER'] } });
  admin = await db.user.create({ data: { githubId: 7130, githubUsername: 'admin-7131', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: alice.id, role: 'CONTRIBUTOR' } });
  agent = await resolvers.Mutation.createAgent({}, { orgRef: org.id, name: 'agent-7131', visibility: 'ORGANIZATION' }, { db, roles: ['ADMIN'], userId: admin.id });
  const app = await db.app.create({
    data: { id: generateId(), name: 'app-7131', urn: `${org.urn}:app-7131`, organizationId: org.id, appAgents: { create: { agentId: agent.id } } },
  });
  appId = app.id;
  await db.appMember.create({ data: { appId, userId: alice.id, role: 'member' } });
  const systemMemoryId = (agent as unknown as { systemMemoryId: string }).systemMemoryId;
  const nodes: Array<{ loc: string; data?: unknown; content?: string }> = [
    { loc: 'conversations' },
    { loc: 'conversations:intake', data: { stageOrder: ['scope'], isSetup: false } },
    { loc: 'conversations:intake:scope', data: { promptRef: 'prompts:intake:scope' } },
    { loc: 'prompts' },
    { loc: 'prompts:intake' },
    { loc: 'prompts:intake:scope', content: 'scope prompt' },
  ];
  for (const n of nodes) {
    await db.node.upsert({
      where: { loc_memoryId: { loc: n.loc, memoryId: systemMemoryId } },
      update: { data: (n.data ?? undefined) as never, content: n.content ?? undefined },
      create: {
        id: generateId(), memoryId: systemMemoryId, loc: n.loc, name: n.loc.split(':').pop()!, nodeType: 'system',
        data: (n.data ?? null) as never, content: n.content ?? null,
      },
    });
  }
  await serveEveryAgent(db);
});

const startChat = () => resolvers.Mutation.startChat({}, { agentRef: agent.id, scope: 'shared', appRef: appId }, ctxFor(alice.id));
/** The usage rows of one node, after the pending usage writes have landed. */
async function usageOf(nodeId: string) {
  await drainNodeUsage(db);
  return db.usageEvent.findMany({ where: { nodeId }, select: { type: true, userId: true, nodeLoc: true, memoryId: true } });
}
async function nodesOfChat(chatId: string) {
  const chat = await chatNodeByLocOrThrow(db, chatId);
  const nodes = await db.node.findMany({ where: { memoryId: chat.memoryId, loc: { startsWith: chatId }, deletedAt: null } });
  return { chat, nodes };
}

describe('usage announcements of the chat and run doors (#7131)', () => {
  it('start chat: the chat node and its messages parent are each one write by the caller', async () => {
    const started = await startChat();
    const { chat, nodes } = await nodesOfChat(started.chatId);
    const messages = nodes.find((n) => n.loc === `${started.chatId}:messages`)!;
    for (const node of [chat, messages]) {
      expect(await usageOf(node.id)).toEqual([{ type: 'write', userId: alice.id, nodeLoc: node.loc, memoryId: node.memoryId }]);
    }
  });

  it('a user message: the message node is one write by the sender', async () => {
    const started = await startChat();
    await resolvers.Mutation.sendChatMessage({}, { chatId: started.chatId, userMessage: 'hello 7131' }, ctxFor(alice.id));
    const { nodes } = await nodesOfChat(started.chatId);
    const message = nodes.find((n) => n.loc.endsWith('-user') && n.content === 'hello 7131')!;
    expect(message).toBeDefined();
    expect(await usageOf(message.id)).toEqual([{ type: 'write', userId: alice.id, nodeLoc: message.loc, memoryId: message.memoryId }]);
  });

  it('the chat summary: the summary node is one write by the submitter', async () => {
    const started = await startChat();
    await resolvers.Mutation.saveChatSummary({}, { chatId: started.chatId, summary: 'summary 7131' }, ctxFor(alice.id));
    const { nodes } = await nodesOfChat(started.chatId);
    const summary = nodes.find((n) => n.tags.includes('summary'))!;
    expect(summary).toBeDefined();
    expect(await usageOf(summary.id)).toEqual([{ type: 'write', userId: alice.id, nodeLoc: summary.loc, memoryId: summary.memoryId }]);
  });

  it('the chat transcript read: each message returned is one read by the caller', async () => {
    const started = await startChat();
    await resolvers.Mutation.sendChatMessage({}, { chatId: started.chatId, userMessage: 'hello 7131' }, ctxFor(alice.id));
    await drainNodeUsage(db);
    await db.usageEvent.deleteMany({});
    const history = await resolvers.Query.chatHistory({}, { chatId: started.chatId }, ctxFor(alice.id));
    expect(history.length).toBeGreaterThan(0);
    await drainNodeUsage(db);
    const { nodes } = await nodesOfChat(started.chatId);
    const messages = nodes.filter((n) => n.loc.startsWith(`${started.chatId}:messages:`));
    expect(messages).toHaveLength(history.length);
    for (const message of messages) {
      expect(await usageOf(message.id)).toEqual([{ type: 'read', userId: alice.id, nodeLoc: message.loc, memoryId: message.memoryId }]);
    }
  });

  it('the render-only runTask read: the run node and the dependency inlined into it are each one read', async () => {
    const memory = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'run-7131' }, { db, roles: ['ADMIN'], userId: admin.id }) as { id: string };
    const stored = await db.memory.findUniqueOrThrow({ where: { id: memory.id }, select: { id: true, urn: true } });
    const task = await db.node.create({ data: { id: generateId(), memoryId: stored.id, loc: 'tasks:render', name: 'Render', nodeType: 'task', content: 'Run it', isRunnable: true, tags: [] } });
    const dep = await db.node.create({ data: { id: generateId(), memoryId: stored.id, loc: 'docs:dep', name: 'Dep', nodeType: 'info', content: 'dependency text', tags: [] } });
    await db.edge.create({ data: { id: generateId(), memoryId: stored.id, sourceId: task.id, targetId: dep.id, loc: 'tasks:render__requires__docs:dep', name: 'requires' } });
    const i = stored.urn.indexOf(':');
    await resolvers.Mutation.runTask({}, { nodeRef: `${stored.urn.slice(0, i)}::${stored.urn.slice(i + 1)}::${task.loc}` }, { db, roles: ['ADMIN'], userId: admin.id });
    for (const node of [task, dep]) {
      const rows = (await usageOf(node.id)).filter((r) => r.type === 'read');
      expect(rows).toEqual([{ type: 'read', userId: admin.id, nodeLoc: node.loc, memoryId: stored.id }]);
    }
  });
});
