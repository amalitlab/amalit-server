/**
 * amalit-server#6332 A3: a turn's prompt and its flow conditions read the chatbot's saved values through the four words
 * (`app.`, `task.`, `channel.`, `user.`; hrn:node:hadronmemory.com:specs:cor:cht:010:02, "The words"), through the turn's
 * own access (`chatbotValues/access.ts`), and nothing else does. Driven through the real `startChat`, `sendChatMessage`
 * and `processChatResponse` on a real database; the values are saved by real turns (A2).
 *
 * Acceptance pins of the issue body: 11; 3 (read side); 2 and 5 on the turn surface; 22 (read side, with Victor's cases,
 * including the one where the unshared value IS given); and outside a turn a word reads empty.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { parseDataKey } from '../../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { compileTemplate } from '../../../../core/lib/includes/template.js';
import { evaluateEdgeCondition } from '../../../../core/lib/edge-conditions/index.js';
import { validateEntryCondition } from '../../../../core/lib/edge-conditions/entryCondition.js';
import { turnValueWords } from '../../../lib/chatTurnValues.js';
import { deriveEdgeLoc } from '../../../../core/lib/edgeLoc.js';
import type { Prisma } from '../../../../../generated/prisma/index.js';

let org: { id: string; urn: string };
let ana: { id: string };
let ben: { id: string };
let cy: { id: string };
let agentId: string;
let systemMemoryId: string;
let appId: string;
const stageIds: Record<string, string> = {};

const ctxFor = (userId: string): Context => ({ workerCredential: null, db, roles: ['READER'], userId });

const FIELDS = [
  { field: 'app.plan' },
  { field: 'task.goal' },
  { field: 'channel.topic' },
  { field: 'industry' },
  { field: 'user.age', shape: 'number' },
  { field: 'user.nickname', shared: true },
  { field: 'channel.user.mood' },
  { field: 'user.weight', store: 'log' },
  { field: 'channel.items', store: 'list' },
];

/** Every word, a bare name, a log's newest entry and a list's items, each between markers. */
const PROMPT = [
  'plan=[{{app.plan}}]', 'goal=[{{task.goal}}]', 'topic=[{{channel.topic}}]', 'bare=[{{industry}}]',
  'age=[{{user.age}}]', 'nick=[{{user.nickname}}]', 'mood=[{{channel.user.mood}}]', 'weight=[{{user.weight.last}}]',
  'items=[{{#channel.items}}{{key}}:{{value}},{{/channel.items}}]', 'whole=[{{user}}]',
].join(';');

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-6332r', urn: 'org-6332r' } });
  const admin = await db.user.create({ data: { handle: 'admin-6332r', roles: ['ADMIN'] } });
  ana = await db.user.create({ data: { handle: 'ana-6332r', roles: ['READER'] } });
  ben = await db.user.create({ data: { handle: 'ben-6332r', roles: ['READER'] } });
  cy = await db.user.create({ data: { handle: 'cy-6332r', roles: ['READER'] } });
  for (const u of [admin, ana, ben, cy]) {
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: u === admin ? 'ADMIN' : 'CONTRIBUTOR' } });
  }
  const created = await resolvers.Mutation.createAgent(
    {}, { orgRef: org.id, name: 'read-agent', visibility: 'ORGANIZATION' },
    { db, roles: ['ADMIN'], userId: admin.id },
  );
  agentId = created.id;
  systemMemoryId = created.systemMemoryId!;
  const app = await db.app.create({
    data: { id: generateId(), name: 'read-app', urn: `${org.urn}:read-app`, organizationId: org.id, appAgents: { create: { agentId } } },
  });
  appId = app.id;
  for (const u of [ana, ben, cy]) await db.appMember.create({ data: { appId, userId: u.id, role: 'member' } });
  const nodes: Array<{ loc: string; data?: unknown; content?: string }> = [
    { loc: 'config', data: {} },
    { loc: 'conversations' },
    { loc: 'conversations:intake', data: { stageOrder: ['scope'], isSetup: false } },
    { loc: 'conversations:intake:scope', data: { promptRef: 'prompts:intake:scope', extractionSpec: FIELDS } },
    { loc: 'conversations:detour', data: { stageOrder: ['fill'], isSetup: false } },
    { loc: 'conversations:detour:fill', data: { promptRef: 'prompts:intake:scope' } },
    { loc: 'prompts' },
    { loc: 'prompts:intake' },
    { loc: 'prompts:intake:scope', content: PROMPT },
  ];
  for (const n of nodes) {
    const node = await db.node.upsert({
      where: { loc_memoryId: { loc: n.loc, memoryId: systemMemoryId } },
      update: { data: (n.data ?? undefined) as never, content: n.content ?? undefined },
      create: {
        id: generateId(), memoryId: systemMemoryId, loc: n.loc, name: n.loc.split(':').pop()!, nodeType: 'system',
        data: (n.data ?? null) as never, content: n.content ?? null,
      },
    });
    stageIds[n.loc] = node.id;
  }
  await serveEveryAgent(db);
});

afterEach(() => sessionKeyCache.clear());

async function start(userId: string, scope: 'shared' | 'private' = 'shared') {
  const out = await resolvers.Mutation.startChat({}, { agentRef: agentId, scope, appRef: appId, conversationName: 'intake' }, ctxFor(userId));
  const root = await chatNodeByLocOrThrow(db, out.chatId);
  const channel = await db.channel.findUniqueOrThrow({ where: { chatRootNodeId: root.id }, select: { id: true } });
  return { chatId: out.chatId, id: root.id, memoryId: root.memoryId, loc: root.loc, channelId: channel.id, systemMessage: out.systemMessage as string };
}

type Unsaved = Array<{ field: string; reason: string }>;
async function turn(userId: string, chatId: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return await resolvers.Mutation.processChatResponse(
    {}, { chatId, toolResponse: { message: 'reply-6332r', data, next_stage: 'scope', onTrack: true, ...extra } }, ctxFor(userId),
  ) as { unsavedValues: Unsaved; conversationHandoff?: string | null };
}

async function promptFor(userId: string, chatId: string) {
  const sent = await resolvers.Mutation.sendChatMessage({}, { chatId, userMessage: 'hi' }, ctxFor(userId));
  return sent.systemMessage as string;
}

/** The value between the markers of `name` in a compiled prompt. */
function read(prompt: string, name: string): string {
  const m = new RegExp(`${name}=\\[([^\\]]*)\\]`).exec(prompt);
  if (!m) throw new Error(`no ${name}= in the prompt`);
  return m[1];
}

async function postAs(chat: { memoryId: string; loc: string }, n: number, who: { createdBy?: string; forUserId?: string }) {
  await db.node.create({
    data: {
      id: generateId(), memoryId: chat.memoryId, loc: `${chat.loc}:messages:${900 + n}-user`, name: `${900 + n}-user`, nodeType: 'record',
      content: 'hello', createdBy: who.createdBy ?? null,
      data: { role: 'user', ...(who.forUserId ? { sentByApp: { appId, forUserId: who.forUserId } } : {}) },
    },
  });
}

/** Ana, alone in her chat, saves one value of every word and shape. */
async function anaSavesEverything() {
  const chat = await start(ana.id);
  const out = await turn(ana.id, chat.chatId, {
    'app.plan': 'gold', 'channel.topic': 'Lisbon', industry: 'farming', 'user.age': 30, 'user.nickname': 'Annie',
    'channel.user.mood': 'calm', 'user.weight': 70, 'channel.items': { item: 'new', value: 'Tram' },
  });
  expect(out.unsavedValues).toEqual([]);
  await turn(ana.id, chat.chatId, { 'user.weight': 68, 'channel.items': { item: 'new', value: 'Fado' } });
  return chat;
}

describe('#6332 A3 acceptance 11: the four words read the store; a bare name reads what the authors wrote', () => {
  it('every word and shape reads back in the turn\'s prompt', async () => {
    const chat = await anaSavesEverything();
    const prompt = await promptFor(ana.id, chat.chatId);
    expect(read(prompt, 'plan')).toBe('gold');
    expect(read(prompt, 'goal')).toBe(''); // no task until #6854
    expect(read(prompt, 'topic')).toBe('Lisbon');
    expect(read(prompt, 'age')).toBe('30');
    expect(read(prompt, 'nick')).toBe('Annie');
    expect(read(prompt, 'mood')).toBe('calm');
    expect(read(prompt, 'weight')).toBe('68'); // `.last` is the newest entry
    expect(read(prompt, 'items')).toBe('fado:Fado,tram:Tram,');
    expect(read(prompt, 'whole')).toBe(''); // a word rendered whole prints nothing and fails nothing
  });

  it('a bare name reads the data node, never a saved value; a word never reads a node or a data field of its name', async () => {
    const chat = await anaSavesEverything();
    // The authors' bag holds fields named like the words (listed memory-wide, so the #910 filter, which stays until the
    // contract step, would let a bare name read them), and nodes named like them exist: none of it is read by a word.
    await db.node.create({
      data: {
        id: generateId(), memoryId: chat.memoryId, loc: 'data', name: 'data', nodeType: 'info',
        data: { memoryWideKeys: ['industry', 'user', 'app', 'channel'], industry: 'authored-industry', user: { age: 'NODE-AGE' }, app: { plan: 'NODE-PLAN' }, channel: { topic: 'NODE-TOPIC' } },
      },
    });
    for (const loc of ['user', 'task', 'app', 'channel']) {
      await db.node.create({ data: { id: generateId(), memoryId: chat.memoryId, loc, name: loc, nodeType: 'info', data: { age: 'N', goal: 'N', plan: 'N', topic: 'N' } } });
    }
    const prompt = await promptFor(ana.id, chat.chatId);
    expect(read(prompt, 'bare')).toBe('authored-industry');
    expect([read(prompt, 'age'), read(prompt, 'plan'), read(prompt, 'topic'), read(prompt, 'goal')]).toEqual(['30', 'gold', 'Lisbon', '']);
    expect(prompt).not.toMatch(/NODE-|=\[N\]/);
  });

  it('a bare name the turn saved (filed as channel.) is not read by the bare name', async () => {
    const chat = await anaSavesEverything();
    expect(read(await promptFor(ana.id, chat.chatId), 'bare')).toBe('');
  });

  it('a new chat\'s first prompt reads the App\'s values and the starter\'s own, and no other chat\'s channel values', async () => {
    await anaSavesEverything();
    const next = await start(ana.id);
    expect([read(next.systemMessage, 'plan'), read(next.systemMessage, 'age'), read(next.systemMessage, 'topic')]).toEqual(['gold', '30', '']);
    // Ben's first prompt reads the App's values, never Ana's.
    const bens = await start(ben.id);
    expect([read(bens.systemMessage, 'plan'), read(bens.systemMessage, 'age'), read(bens.systemMessage, 'nick')]).toEqual(['gold', '', '']);
  });
});

describe('#6332 A3 outside a turn, a word reads empty', () => {
  it('compileTemplate with no view reads no saved value, whatever the data node holds', async () => {
    const chat = await anaSavesEverything();
    await db.node.create({
      data: { id: generateId(), memoryId: chat.memoryId, loc: 'data', name: 'data', nodeType: 'info', data: { memoryWideKeys: ['industry', 'user'], user: { age: 'NODE-AGE' }, industry: 'authored' } },
    });
    const out = await compileTemplate('a={{user.age}};p={{app.plan}};t={{channel.topic}};b={{industry}}', null, chat.memoryId, db, {}, ana.id);
    expect(out).toBe('a=;p=;t=;b=authored');
  });

  it('a condition with no view reads the words as missing', async () => {
    await anaSavesEverything();
    const r = await evaluateEdgeCondition({
      condition: { missing: ['app.plan', 'user.age'] }, edge: { id: 'e', sourceNodeUrn: 'e' }, memoryLayers: [], agent: {},
    });
    expect(r).toEqual({ ok: true, fired: true });
  });
});

describe('#6332 A3 acceptance 3 and 22 (read side): an unshared value reaches the model only when its person is alone', () => {
  it('Victor\'s third case: one person, the Agent\'s replies and nobody else: the unshared value IS given', async () => {
    const chat = await anaSavesEverything();
    // The chat holds Ana's messages and the Agent's replies (anaSavesEverything's turns and this send).
    await resolvers.Mutation.sendChatMessage({}, { chatId: chat.chatId, userMessage: 'again' }, ctxFor(ana.id));
    const prompt = await promptFor(ana.id, chat.chatId);
    expect([read(prompt, 'age'), read(prompt, 'mood'), read(prompt, 'weight')]).toEqual(['30', 'calm', '68']);
  });

  it('a second person member: not given in either person\'s turn; a shared value still is, to its own person only', async () => {
    const chat = await anaSavesEverything();
    await db.channelMember.create({ data: { channelId: chat.channelId, userId: ben.id } });
    const anas = await promptFor(ana.id, chat.chatId);
    expect([read(anas, 'age'), read(anas, 'mood'), read(anas, 'weight')]).toEqual(['', '', '']);
    expect([read(anas, 'nick'), read(anas, 'topic'), read(anas, 'plan')]).toEqual(['Annie', 'Lisbon', 'gold']);
    const bens = await promptFor(ben.id, chat.chatId);
    expect([read(bens, 'age'), read(bens, 'mood'), read(bens, 'nick')]).toEqual(['', '', '']);
    expect(read(bens, 'topic')).toBe('Lisbon');
  });

  it('22: a person who is not a member but has posted (deleted messages too) makes Ana not alone, in either person\'s turn', async () => {
    const chat = await anaSavesEverything();
    await postAs(chat, 1, { createdBy: ben.id });
    await db.node.updateMany({ where: { memoryId: chat.memoryId, loc: `${chat.loc}:messages:901-user` }, data: { deletedAt: new Date() } });
    expect(await db.channelMember.count({ where: { channelId: chat.channelId, userId: ben.id } })).toBe(0);
    expect(read(await promptFor(ana.id, chat.chatId), 'age')).toBe('');
    expect(read(await promptFor(ben.id, chat.chatId), 'age')).toBe('');
  });

  it('22: an earlier App-key turn for someone else, and a message with no known writer, each make Ana not alone', async () => {
    const forCy = await anaSavesEverything();
    await postAs(forCy, 1, { forUserId: cy.id });
    expect(read(await promptFor(ana.id, forCy.chatId), 'age')).toBe('');

    await cleanValuesAndPosts();
    const unknown = await anaSavesEverything();
    await postAs(unknown, 2, {});
    expect(read(await promptFor(ana.id, unknown.chatId), 'age')).toBe('');
  });

  it('22: a stored key mark naming Ana herself never lowers the count (Ben, who posted, still counts)', async () => {
    const chat = await anaSavesEverything();
    await postAs(chat, 1, { createdBy: ben.id });
    await postAs(chat, 2, { forUserId: ana.id });
    expect(read(await promptFor(ana.id, chat.chatId), 'age')).toBe('');
  });

  async function cleanValuesAndPosts() {
    await db.chatbotValue.deleteMany({ where: { appId } });
  }
});

describe('#6332 A3 acceptance 2 and 5 on the turn surface', () => {
  it('another member\'s turn in their own chat never reads Ana\'s values, shared or not; the App\'s are everyone\'s', async () => {
    await anaSavesEverything();
    const bens = await start(ben.id);
    const prompt = await promptFor(ben.id, bens.chatId);
    expect([read(prompt, 'age'), read(prompt, 'nick'), read(prompt, 'weight'), read(prompt, 'topic'), read(prompt, 'plan')]).toEqual(['', '', '', '', 'gold']);
  });

  it('an App-key turn reads no person\'s value (until A5) and still reads the App\'s and the chat\'s', async () => {
    const chat = await anaSavesEverything();
    const view = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, { speakerId: null, admittedForUserId: ana.id })([
      { word: 'user', key: 'age' }, { word: 'user', key: 'nickname' }, { word: 'app', key: 'plan' }, { word: 'channel', key: 'topic' },
    ]);
    expect(view).toEqual({ app: { plan: 'gold' }, channel: { topic: 'Lisbon' } });
  });

  it('a chat in a personal memory: its own user. and channel. values, the App\'s app. values, never the shared memory\'s user. value', async () => {
    await anaSavesEverything(); // user.age 30 in the App's shared memory
    const kept = await start(ana.id, 'private');
    expect(read(kept.systemMessage, 'age')).toBe('');
    expect(read(kept.systemMessage, 'plan')).toBe('gold');
    await turn(ana.id, kept.chatId, { 'user.age': 31, 'channel.topic': 'Porto' });
    const prompt = await promptFor(ana.id, kept.chatId);
    expect([read(prompt, 'age'), read(prompt, 'topic'), read(prompt, 'plan')]).toEqual(['31', 'Porto', 'gold']);
    // And the shared memory's chat does not read the personal memory's value.
    const shared = await start(ana.id);
    expect(read(shared.systemMessage, 'age')).toBe('30');
  });

  it('an encrypted private memory: its values read while the key is open, and the prompt is not compiled without it', async () => {
    const chat = await start(ana.id, 'private');
    await db.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
    sessionKeyCache.set('chat-6332r', chat.memoryId, parseDataKey(Buffer.alloc(32, 9).toString('base64')), { memoryClass: 'private' });
    await turn(ana.id, chat.chatId, { 'user.age': 44, 'channel.topic': 'SEALED' });
    expect((await db.chatbotValue.findMany({ where: { memoryId: chat.memoryId } })).every(r => r.isEncrypted && !JSON.stringify(r.value).includes('SEALED'))).toBe(true);
    const view = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, { speakerId: ana.id, admittedForUserId: null })([
      { word: 'user', key: 'age' }, { word: 'channel', key: 'topic' },
    ]);
    expect(view).toEqual({ user: { age: 44 }, channel: { topic: 'SEALED' } });
    sessionKeyCache.clear();
    const locked = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, { speakerId: ana.id, admittedForUserId: null })([
      { word: 'user', key: 'age' }, { word: 'channel', key: 'topic' },
    ]);
    expect(locked).toEqual({});
  });
});

describe('#6332 A3 acceptance 11: a flow condition reads by the same rule', () => {
  async function detourUnless(condition: unknown) {
    await db.edge.create({
      data: {
        id: generateId(), memoryId: systemMemoryId,
        loc: deriveEdgeLoc('conversations:intake:scope', 'Detour', 'conversations:detour'),
        sourceId: stageIds['conversations:intake:scope'], targetId: stageIds['conversations:detour'],
        name: 'Detour', condition: condition as never, data: { timing: 'on_complete', behavior: 'detour' },
      },
    });
  }

  it('the same turn\'s on-complete rule reads the value it has just saved', async () => {
    await detourUnless({ '!': { var: 'user.age' } });
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'user.age': 30 }, { next_stage: null, goal_reached: true });
    expect(out.conversationHandoff ?? null).toBeNull();
  });

  it('with no saved value the rule fires (the mutant for the pin above)', async () => {
    await detourUnless({ '!': { var: 'user.age' } });
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, {}, { next_stage: null, goal_reached: true });
    expect(out.conversationHandoff).toBe('detour');
  });

  it('memory.x reads the data node, never a saved value; an unshared value is not read with a second person there', async () => {
    await detourUnless({ and: [{ '!': { var: 'memory.age' } }, { '!': { var: 'user.age' } }] });
    const chat = await start(ana.id);
    await db.channelMember.create({ data: { channelId: chat.channelId, userId: ben.id } });
    const out = await turn(ana.id, chat.chatId, { 'user.age': { person: '@ana-6332r', value: 30 } }, { next_stage: null, goal_reached: true });
    expect(out.unsavedValues).toEqual([]);
    expect(out.conversationHandoff).toBe('detour');
  });

  it('an entry condition may read app. and user., and is refused a channel. variable (a chat that does not exist has none)', () => {
    expect(validateEntryCondition({ var: 'user.age' })).toEqual({ ok: true });
    expect(validateEntryCondition({ var: 'app.plan' })).toEqual({ ok: true });
    expect(validateEntryCondition({ var: 'channel.topic' })).toMatchObject({ ok: false, error: { code: 'SCOPE_NOT_AVAILABLE_AT_START' } });
    expect(validateEntryCondition({ var: 'channel.user.mood' })).toMatchObject({ ok: false, error: { code: 'SCOPE_NOT_AVAILABLE_AT_START' } });
  });
});
