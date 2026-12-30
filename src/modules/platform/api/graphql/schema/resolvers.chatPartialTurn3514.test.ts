/**
 * #3514 — processChatResponse commits the assistant message and counter, then advances the stage. Chip's five wire
 * cases (issue #3514) were about the authoring gate refusing the extraction's write into a governed `data` node.
 *
 * amalit-server#6332 A2: extraction no longer writes a node (acceptance 1). Its values commit with the assistant message,
 * in the chatbot's value store, so a governed `data` node is never the target and the gate never refuses a turn: the
 * cases that were refusals are now successes that leave the node, its stamp and its revisions untouched. The routing
 * leg's report (#4036) is unchanged and pinned in its own file.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';

let alice: { id: string };
let agent: { id: string };
let appId: string;
const ctxFor = (userId: string): Context => ({ workerCredential: null, db, roles: ['READER'], userId });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'org-3514', urn: 'org-3514' } });
  alice = await db.user.create({ data: { githubId: 35141, githubUsername: 'alice-3514', roles: ['READER'] } });
  const admin = await db.user.create({ data: { githubId: 35140, githubUsername: 'admin-3514', roles: ['ADMIN'] } });
  for (const u of [admin, alice]) {
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: u === admin ? 'ADMIN' : 'CONTRIBUTOR' } });
  }
  agent = await resolvers.Mutation.createAgent({}, { orgRef: org.id, name: 'intake-agent', visibility: 'ORGANIZATION' }, { db, roles: ['ADMIN'], userId: admin.id });
  const systemMemoryId = (agent as unknown as { systemMemoryId: string }).systemMemoryId;
  const nodes: Array<{ loc: string; data?: unknown; content?: string }> = [
    { loc: 'config', data: { agentExtractionSpec: [{ field: 'channel.region' }] } },
    { loc: 'conversations' },
    { loc: 'conversations:intake', data: { stageOrder: ['scope', 'wrap'], isSetup: false } },
    { loc: 'conversations:intake:scope', data: { promptRef: 'prompts:intake:scope' } },
    { loc: 'conversations:intake:wrap', data: { promptRef: 'prompts:intake:scope' } },
    { loc: 'prompts' },
    { loc: 'prompts:intake' },
    { loc: 'prompts:intake:scope', content: 'region={{region}}' },
  ];
  for (const n of nodes) {
    await db.node.upsert({
      where: { loc_memoryId: { loc: n.loc, memoryId: systemMemoryId } },
      update: { data: (n.data ?? undefined) as never, content: n.content ?? undefined },
      create: { id: generateId(), memoryId: systemMemoryId, loc: n.loc, name: n.loc.split(':').pop()!, nodeType: 'system', data: (n.data ?? null) as never, content: n.content ?? null },
    });
  }
  // #4046: these turn tests start through a licensed App, never an App-less non-manager read.
  appId = (await db.app.create({ data: { name: 'Turn fixture', urn: 'org-3514:chat-app', organizationId: org.id,
    appAgents: { create: { agentId: agent.id } } } })).id;
  await serveEveryAgent(db);
});

const startChat = () => resolvers.Mutation.startChat({}, { agentRef: agent.id, scope: 'private', appRef: appId }, ctxFor(alice.id));
const respond = (chatId: string, toolResponse: Record<string, unknown>) =>
  resolvers.Mutation.processChatResponse({}, { chatId, toolResponse }, ctxFor(alice.id));

async function state(chatId: string) {
  const chat = await chatNodeByLocOrThrow(db, chatId);
  const data = await db.node.findFirst({ where: { memoryId: chat.memoryId, loc: 'data', deletedAt: null } });
  const assistants = await db.node.count({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chatId}:messages:` }, name: { endsWith: '-assistant' } } });
  const root = (await db.node.findUniqueOrThrow({ where: { id: chat.id } })).data as Record<string, unknown>;
  const revisions = data ? await db.nodeRevision.count({ where: { nodeId: data.id } }) : 0;
  // #3496: the operational counter moved out of revisioned root data; stage remains there.
  const counter = await db.chatRootCounter.findUniqueOrThrow({ where: { chatRootNodeId: chat.id }, select: { messageCount: true } });
  expect(root).not.toHaveProperty('messageCount');
  return { memoryId: chat.memoryId, assistants, count: counter.messageCount, stage: root.stageName, data: data?.data ?? null, revisions };
}

/** Seed the data node, then govern it: role `guide` with a required author task (runnable unless told otherwise). */
async function governed(chatId: string, opts: { runnable?: boolean } = {}) {
  const { memoryId } = await state(chatId);
  await db.node.updateMany({ where: { memoryId, loc: 'data' }, data: { role: 'guide' } });
  const task = await db.node.create({ data: { id: generateId(), memoryId, loc: 'author-task', name: 'Author task', isRunnable: opts.runnable !== false, content: 'how' } });
  const config = await db.memoryConfig.upsert({ where: { memoryId }, update: {}, create: { id: generateId(), memoryId } });
  await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: task.id, authorTaskRequired: true } });
}

const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => e as { extensions?: Record<string, any>; message: string });
const regionValue = async () => (await db.chatbotValue.findFirst({ where: { key: 'region' }, select: { value: true } }))?.value;

describe('#3514 / #6332 A2 — a governed data node is never the extraction\'s target', () => {
  async function seeded() {
    const chat = await startChat();
    await respond(chat.chatId, { message: 'first', data: { 'channel.region': 'EU' }, onTrack: true });
    const { memoryId } = await state(chat.chatId);
    // The node as the old path left it, and as an author may keep it.
    await db.node.create({ data: { id: generateId(), memoryId, loc: 'data', name: 'data', nodeType: 'info', data: { region: 'EU' } } });
    return chat.chatId;
  }

  const SUCCESS_KEYS = ['chatEnded', 'conversationCompleted', 'conversationHandoff', 'detourReturned', 'displayMessage', 'newStageName', 'offTrackReason', 'onTrack', 'routingSkipped', 'stageTransitioned', 'unsavedValues'];

  it('case 2: a changed value with a required author task: success, the stage advances, the node is untouched', async () => {
    const chatId = await seeded();
    await governed(chatId);
    const before = await state(chatId);
    const ok = await respond(chatId, { message: 'second', data: { 'channel.region': 'US' }, next_stage: 'wrap', onTrack: true });
    expect(Object.keys(ok).sort()).toEqual(SUCCESS_KEYS);
    expect(ok).toMatchObject({ stageTransitioned: true, newStageName: 'wrap', unsavedValues: [] });
    const after = await state(chatId);
    expect([after.assistants, after.count, after.stage]).toEqual([before.assistants + 1, Number(before.count) + 1, 'wrap']);
    expect(after.data).toEqual(before.data);
    expect(after.revisions).toBe(before.revisions);
    expect(await regionValue()).toBe('US');
  });

  it('case 3: a required task that is not runnable no longer matters to a turn', async () => {
    const chatId = await seeded();
    await governed(chatId, { runnable: false });
    const before = await state(chatId);
    const ok = await respond(chatId, { message: 'second', data: { 'channel.region': 'US' }, next_stage: 'wrap', onTrack: true });
    expect(ok).toMatchObject({ stageTransitioned: true });
    const after = await state(chatId);
    expect(after.data).toEqual(before.data);
    expect(after.revisions).toBe(before.revisions);
  });

  it('case 1: no role requirement: success, additive routing fields, no report, the node untouched', async () => {
    const chatId = await seeded();
    const ok = await respond(chatId, { message: 'x', data: { 'channel.region': 'US' }, next_stage: 'wrap', onTrack: true });
    expect(Object.keys(ok).sort()).toEqual(SUCCESS_KEYS);
    expect(ok).toMatchObject({ stageTransitioned: true, newStageName: 'wrap' });
    expect((await state(chatId)).data).toEqual({ region: 'EU' });
  });

  it('case 4: a governed node and the value already stored: success', async () => {
    const chatId = await seeded();
    await governed(chatId);
    const before = await state(chatId);
    const ok = await respond(chatId, { message: 'x', data: { 'channel.region': 'EU' }, next_stage: 'wrap', onTrack: true });
    expect(ok).toMatchObject({ stageTransitioned: true });
    expect((await state(chatId)).revisions).toBe(before.revisions);
  });

  it('case 5: a governed node and a message-only turn: success, stage advances', async () => {
    const chatId = await seeded();
    await governed(chatId);
    const ok = await respond(chatId, { message: 'x', next_stage: 'wrap', onTrack: true });
    expect(Object.keys(ok).sort()).toEqual(SUCCESS_KEYS);
    expect(ok).toMatchObject({ stageTransitioned: true });
  });

  it('an error before the turn carries no report', async () => {
    const e = await refusal(respond(`no-such-chat-${generateId()}`, { message: 'x', data: { 'channel.region': 'US' } }));
    expect(e).not.toBeNull();
    expect(e?.extensions?.partialTurn).toBeUndefined();
  });

  it('the SDL says the values commit with the message, and that repeating the call may append another assistant message', () => {
    const doc = typeDefs.slice(typeDefs.indexOf('Process the LLM'), typeDefs.indexOf('processChatResponse(chatId'));
    expect(doc).toContain('partialTurn');
    expect(doc).toContain('unsavedValues');
    expect(doc).toMatch(/may append another assistant message/);
    expect(doc).toMatch(/not atomic/i);
    expect(doc).not.toContain('AUTHORING_ATTESTATION_MISSING');
  });
});
