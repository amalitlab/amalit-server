/**
 * amalit-server#6332 A3: a turn's prompt and its flow conditions read the chatbot's saved values through the four words
 * (`app.`, `task.`, `channel.`, `user.`; hrn:node:hadronmemory.com:specs:cor:cht:010:02, "The words"), through the turn's
 * own access (`chatbotValues/access.ts`), and nothing else does. Driven through the real `startChat`, `sendChatMessage`
 * and `processChatResponse` on a real database; the values are saved by real turns (A2).
 *
 * Acceptance pins of the issue body: 11; 3 (read side); 2 and 5 on the turn surface; 22 (read side, with Victor's cases,
 * including the one where the unshared value IS given); and outside a turn a word reads empty.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
import { startValueWords, turnFieldsOf, turnToolContext, turnValueWords, turnWhoOf } from '../../../lib/chatTurnValues.js';
import { chatbotValueListKeys, readChatbotValues, readTurnValueWords } from '../../../lib/chatbotValues/store.js';
import type { ChatbotValueReadTurn } from '../../../lib/chatbotValues/access.js';
import { log } from '../../../../../shared/lib/log/index.js';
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

afterEach(() => { sessionKeyCache.clear(); vi.restoreAllMocks(); });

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
    const warn = vi.spyOn(log, 'warn');
    const prompt = await promptFor(ana.id, chat.chatId);
    expect(read(prompt, 'bare')).toBe('authored-industry');
    // The authored fields the words hide are named, by word and memory, never by value (BLIND P2 4 at cc144bfc).
    const hidden = warn.mock.calls.map(([fields]) => fields as { event?: string; word?: string; memoryId?: string })
      .filter(f => f.event === 'template_value_word_shadows_authored_field');
    expect(hidden.map(f => f.word).sort()).toEqual(['app', 'channel', 'user']); // each once, not collapsed into a set
    expect(hidden.every(f => f.memoryId === chat.memoryId)).toBe(true);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/NODE-/);
    // Once per memory and word in a process: the next prompt of the same chat says nothing more.
    warn.mockClear();
    await promptFor(ana.id, chat.chatId);
    expect(warn.mock.calls.filter(([f]) => (f as { event?: string }).event === 'template_value_word_shadows_authored_field')).toEqual([]);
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

  // #6332 A5 (QAOH): a key's turn is the turn of the person the key was admitted for, for its reads as for its save, so the
  // same turn never reads as two people: it reads what her own turn reads, and the request's user changes nothing.
  it('an App-key turn reads as the person it was admitted for: what her own turn reads, the App\'s and the chat\'s included', async () => {
    const chat = await anaSavesEverything();
    const refs = [{ word: 'user', key: 'age' }, { word: 'user', key: 'nickname' }, { word: 'app', key: 'plan' }, { word: 'channel', key: 'topic' }] as const;
    const keys = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, turnWhoOf(ben.id, { forUserId: ana.id }))([...refs]);
    const hers = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, turnWhoOf(ana.id, null))([...refs]);
    expect(keys).toEqual(hers);
    expect(Object.keys((keys as { user?: object }).user ?? {})).not.toHaveLength(0);
  });

  // #9958 F2 (the A5 SECURITY seat, P3): the lists a key's turn offers the model are read as the admitted person too, so the
  // model sees her own list's item keys, as on her own turn; the speaker (nobody, on a key turn) would see none.
  it('an App-key turn offers the model the admitted person\'s own list item keys (turnToolContext)', async () => {
    const chat = await start(ana.id);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: chat.memoryId }, select: { class: true } });
    await db.chatbotValue.create({ data: {
      appId, scope: 'CHANNEL', channelId: chat.channelId, memoryId: memory.class === 'app' ? null : chat.memoryId, userId: ana.id, shared: false,
      key: 'notes', itemKey: 'tram', shape: 'LIST_ITEM', value: 'Tram', writtenByKind: 'AGENT',
    } });
    const fields = turnFieldsOf([{ field: 'channel.user.notes', store: 'list' }], null, null);
    const field = fields.get('channel.user.notes');
    if (!field || 'refused' in field) throw new Error('channel.user.notes parses');
    const keys = await turnToolContext(db as unknown as Prisma.TransactionClient, chat, turnWhoOf(ben.id, { forUserId: ana.id }), fields);
    const hers = await turnToolContext(db as unknown as Prisma.TransactionClient, chat, turnWhoOf(ana.id, null), fields);
    expect(keys.fieldContext(field).itemKeys).toEqual(['tram']);
    expect(keys.fieldContext(field).itemKeys).toEqual(hers.fieldContext(field).itemKeys);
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
    const sealed = await db.chatbotValue.findMany({ where: { OR: [{ memoryId: chat.memoryId }, { channelId: chat.channelId }] } });
    expect(sealed.length).toBeGreaterThan(0);
    expect(sealed.every(r => r.isEncrypted && !JSON.stringify(r.value).includes('SEALED'))).toBe(true);
    const view = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, { speakerId: ana.id, admittedForUserId: null, personId: ana.id })([
      { word: 'user', key: 'age' }, { word: 'channel', key: 'topic' },
    ]);
    expect(view).toEqual({ user: { age: 44 }, channel: { topic: 'SEALED' } });
    sessionKeyCache.clear();
    const locked = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, { speakerId: ana.id, admittedForUserId: null, personId: ana.id })([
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

  it('the positive form: a rule on the saved value is taken (so a null handoff above is a read, not an evaluation error)', async () => {
    await detourUnless({ '==': [{ var: 'user.age' }, 30] });
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'user.age': 30 }, { next_stage: null, goal_reached: true });
    expect(out.conversationHandoff).toBe('detour');
  });

  it('memory.x reads the data node, never a saved value', async () => {
    await detourUnless({ '!': { var: 'memory.age' } });
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'user.age': 30 }, { next_stage: null, goal_reached: true });
    expect(out.unsavedValues).toEqual([]);
    expect(out.conversationHandoff).toBe('detour');
  });

  it('an unshared value is not read with a second person there: the positive form is not taken', async () => {
    await detourUnless({ '==': [{ var: 'user.age' }, 30] });
    const chat = await start(ana.id);
    await db.channelMember.create({ data: { channelId: chat.channelId, userId: ben.id } });
    const out = await turn(ana.id, chat.chatId, { 'user.age': { person: '@ana-6332r', value: 30 } }, { next_stage: null, goal_reached: true });
    expect(out.unsavedValues).toEqual([]);
    expect(await db.chatbotValue.count({ where: { appId, key: 'age', userId: ana.id } })).toBe(1);
    expect(out.conversationHandoff ?? null).toBeNull();
  });

  it('an entry condition may read app. and user., and is refused a channel. variable (a chat that does not exist has none)', () => {
    expect(validateEntryCondition({ var: 'user.age' })).toEqual({ ok: true });
    expect(validateEntryCondition({ var: 'app.plan' })).toEqual({ ok: true });
    expect(validateEntryCondition({ var: 'channel.topic' })).toMatchObject({ ok: false, error: { code: 'SCOPE_NOT_AVAILABLE_AT_START' } });
    expect(validateEntryCondition({ var: 'channel.user.mood' })).toMatchObject({ ok: false, error: { code: 'SCOPE_NOT_AVAILABLE_AT_START' } });
  });
});

describe('#6332 A3 the seats\' findings at cc144bfc', () => {
  const keyCtx = (keyId: string): Context => ({ db, appId, appKeyId: keyId, roles: [] } as unknown as Context);

  async function detour(condition: unknown) {
    await db.edge.create({
      data: {
        id: generateId(), memoryId: systemMemoryId,
        loc: deriveEdgeLoc('conversations:intake:scope', 'Detour', 'conversations:detour'),
        sourceId: stageIds['conversations:intake:scope'], targetId: stageIds['conversations:detour'],
        name: 'Detour', condition: condition as never, data: { timing: 'on_complete', behavior: 'detour' },
      },
    });
  }

  // #6332 A5 (QAOH): a key's turn is the turn of the person it was admitted for (Ana, whose chat it is), in its prompt and
  // in its routing alike, through the resolvers. Until A5 it read no person's value.
  it('BLIND 1, #6332 A5: an App-key turn reads as the person it was admitted for, in its prompt AND in its routing, through the resolvers', async () => {
    const chat = await anaSavesEverything();
    const key = await db.appKey.create({ data: { id: generateId(), appId, keyHash: `h-6332r-${generateId()}`, keyPreview: 'x' } as never });
    const sent = await resolvers.Mutation.sendChatMessage({}, { chatId: chat.chatId, userMessage: 'for Ana' }, keyCtx(key.id));
    const prompt = sent.systemMessage as string;
    expect([read(prompt, 'age'), read(prompt, 'nick'), read(prompt, 'weight')]).toEqual(['30', 'Annie', '68']);
    expect([read(prompt, 'plan'), read(prompt, 'topic')]).toEqual(['gold', 'Lisbon']);
    // The same key turn's routing reads her value as her own turn does.
    await detour({ '==': [{ var: 'user.age' }, 30] });
    const routed = await resolvers.Mutation.processChatResponse(
      {}, { chatId: chat.chatId, toolResponse: { message: 'r', data: {}, next_stage: null, goal_reached: true, onTrack: true } }, keyCtx(key.id),
    ) as { conversationHandoff?: string | null };
    expect(routed.conversationHandoff).toBe('detour');
  });

  it('BLIND 1 (control): the same key turn\'s routing reads the App\'s value', async () => {
    const chat = await anaSavesEverything();
    const key = await db.appKey.create({ data: { id: generateId(), appId, keyHash: `h-6332r-${generateId()}`, keyPreview: 'x' } as never });
    await resolvers.Mutation.sendChatMessage({}, { chatId: chat.chatId, userMessage: 'for Ana' }, keyCtx(key.id));
    await detour({ '==': [{ var: 'app.plan' }, 'gold'] });
    const routed = await resolvers.Mutation.processChatResponse(
      {}, { chatId: chat.chatId, toolResponse: { message: 'r', data: {}, next_stage: null, goal_reached: true, onTrack: true } }, keyCtx(key.id),
    ) as { conversationHandoff?: string | null };
    expect(routed.conversationHandoff).toBe('detour');
  });

  describe('BLIND 2: startChat runs its entry conditions on the saved values', () => {
    // Conversations are tried in URN order, so `detour` (with the condition) before `intake` (none).
    async function enterDetourWhen(condition: unknown) {
      await db.node.update({ where: { id: stageIds['conversations:detour'] }, data: { data: { stageOrder: ['fill'], isSetup: false, entryCondition: condition } as never } });
    }
    const startAny = async (userId: string, scope: 'shared' | 'private' = 'shared') =>
      (await resolvers.Mutation.startChat({}, { agentRef: agentId, scope, appRef: appId }, ctxFor(userId))).conversationName;

    it('user.: the starter\'s own value decides (positive and negative), another person\'s never does', async () => {
      await anaSavesEverything();
      await enterDetourWhen({ '==': [{ var: 'user.age' }, 30] });
      expect(await startAny(ana.id)).toBe('detour');
      expect(await startAny(ben.id)).toBe('intake');
      await enterDetourWhen({ '!': { var: 'user.age' } });
      expect(await startAny(ana.id)).toBe('intake');
      expect(await startAny(ben.id)).toBe('detour');
    });

    it('app.: read by every starter', async () => {
      await anaSavesEverything();
      await enterDetourWhen({ '==': [{ var: 'app.plan' }, 'gold'] });
      expect(await startAny(ben.id)).toBe('detour');
    });

    it('private scope, the memory not made yet: the App\'s value is read as the prompt reads it; the shared user. value is not', async () => {
      await anaSavesEverything(); // user.age 30 in the App's shared memory
      await enterDetourWhen({ and: [{ '==': [{ var: 'app.plan' }, 'gold'] }, { '!': { var: 'user.age' } }] });
      expect(await db.memory.count({ where: { appId, class: { in: ['personal', 'private'] }, userId: ana.id } })).toBe(0);
      expect(await startAny(ana.id, 'private')).toBe('detour');
    });

    it('private scope, the memory made: its own user. value decides', async () => {
      const kept = await start(ana.id, 'private');
      await turn(ana.id, kept.chatId, { 'user.age': 31 });
      await enterDetourWhen({ '==': [{ var: 'user.age' }, 31] });
      expect(await startAny(ana.id, 'private')).toBe('detour');
      expect(await startAny(ana.id, 'shared')).toBe('intake');
    });
  });

  it('LOCAL P2 / BLIND 3: a start for someone other than its starter never gives the starter\'s unshared value', async () => {
    await anaSavesEverything();
    const shared = await db.memory.findFirstOrThrow({ where: { appId, class: 'app' }, select: { id: true } });
    const refs = [{ word: 'user' as const, key: 'age' }, { word: 'user' as const, key: 'nickname' }];
    const forBen = await startValueWords(db as unknown as Prisma.TransactionClient, { appId, memoryId: shared.id, shared: true, starterId: ana.id, memberId: ben.id })(refs);
    expect(forBen).toEqual({ user: { nickname: 'Annie' } }); // shared only
    const forAna = await startValueWords(db as unknown as Prisma.TransactionClient, { appId, memoryId: shared.id, shared: true, starterId: ana.id, memberId: ana.id })(refs);
    expect(forAna).toEqual({ user: { age: 30, nickname: 'Annie' } });
  });

  it('BLIND 5: a second App\'s values are never read, the same key and the same person', async () => {
    await anaSavesEverything(); // app.plan gold, user.age 30 in read-app
    const other = await db.app.create({
      data: { id: generateId(), name: 'other-app', urn: `${org.urn}:other-app`, organizationId: org.id, appAgents: { create: { agentId } } },
    });
    await db.appMember.create({ data: { appId: other.id, userId: ana.id, role: 'member' } });
    await serveEveryAgent(db);
    const out = await resolvers.Mutation.startChat({}, { agentRef: agentId, scope: 'shared', appRef: other.id, conversationName: 'intake' }, ctxFor(ana.id));
    const prompt = out.systemMessage as string;
    expect([read(prompt, 'plan'), read(prompt, 'age'), read(prompt, 'nick')]).toEqual(['', '', '']);
  });

  it('BLIND delta 4: on the turn path too, each App reads only its own values (the same Agent, the same person)', async () => {
    const first = await anaSavesEverything(); // read-app: app.plan gold, user.age 30, channel.topic Lisbon
    const other = await db.app.create({
      data: { id: generateId(), name: 'other-app-t', urn: `${org.urn}:other-app-t`, organizationId: org.id, appAgents: { create: { agentId } } },
    });
    await db.appMember.create({ data: { appId: other.id, userId: ana.id, role: 'member' } });
    await serveEveryAgent(db);
    const out = await resolvers.Mutation.startChat({}, { agentRef: agentId, scope: 'shared', appRef: other.id, conversationName: 'intake' }, ctxFor(ana.id));
    expect((await turn(ana.id, out.chatId, { 'app.plan': 'silver', 'user.age': 50, 'channel.topic': 'Porto' })).unsavedValues).toEqual([]);
    const theirs = await promptFor(ana.id, out.chatId);
    expect([read(theirs, 'plan'), read(theirs, 'age'), read(theirs, 'topic'), read(theirs, 'nick')]).toEqual(['silver', '50', 'Porto', '']);
    const ours = await promptFor(ana.id, first.chatId);
    expect([read(ours, 'plan'), read(ours, 'age'), read(ours, 'topic'), read(ours, 'nick')]).toEqual(['gold', '30', 'Lisbon', 'Annie']);
  });

  it('BLIND delta P3, #6332 A5: a key turn\'s person is the one it was admitted for, whatever user the request carries; it has no writer (turnWhoOf)', () => {
    expect(turnWhoOf(ben.id, { forUserId: ana.id })).toEqual({ speakerId: null, admittedForUserId: ana.id, personId: ana.id });
    expect(turnWhoOf(ana.id, null)).toEqual({ speakerId: ana.id, admittedForUserId: null, personId: ana.id });
    expect(turnWhoOf(undefined, null)).toEqual({ speakerId: null, admittedForUserId: null, personId: null });
  });

  it('George P3 / Riana P3: a word\'s bag has no prototype, so a template never reads an inherited member', async () => {
    const chat = await anaSavesEverything();
    const out = await compileTemplate(
      'c=[{{user.constructor}}];t=[{{app.toString}}];p=[{{channel.__proto__}}];a=[{{user.age}}]', null, chat.memoryId, db, {}, ana.id,
      { valueWords: turnValueWords(db as unknown as Prisma.TransactionClient, chat, { speakerId: ana.id, admittedForUserId: null, personId: ana.id }) },
    );
    expect(out).toBe('c=[];t=[];p=[];a=[30]');
  });

  it('BLIND 8: a sealed value that does not open is left out and named by its field; the others still read', async () => {
    const chat = await start(ana.id, 'private');
    await db.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
    sessionKeyCache.set('chat-6332r', chat.memoryId, parseDataKey(Buffer.alloc(32, 9).toString('base64')), { memoryClass: 'private' });
    await turn(ana.id, chat.chatId, { 'user.age': 44, 'channel.topic': 'SEALED' });
    const age = await db.chatbotValue.findFirstOrThrow({ where: { key: 'age', userId: ana.id, memoryId: chat.memoryId } });
    await db.chatbotValue.update({ where: { id: age.id }, data: { value: { __enc: 'not-a-sealed-value' } } });
    const error = vi.spyOn(log, 'error');
    const view = await turnValueWords(db as unknown as Prisma.TransactionClient, chat, { speakerId: ana.id, admittedForUserId: null, personId: ana.id })([
      { word: 'user', key: 'age' }, { word: 'channel', key: 'topic' },
    ]);
    expect(view).toEqual({ channel: { topic: 'SEALED' } });
    expect(error.mock.calls.map(([f]) => f)).toContainEqual({ event: 'chatbot_value_unopenable', word: 'user', key: 'age' });
  });
});

describe('#6332 A3 the BLIND delta at 6c90fa9a (Gemma)', () => {
  const tx = () => db as unknown as Prisma.TransactionClient;
  const shadowsOf = (calls: unknown[][]) => calls.map(([f]) => f as { event?: string; word?: string })
    .filter(f => f.event === 'template_value_word_shadows_authored_field').map(f => f.word);

  it('F1: a list reads by item key in code-unit order whatever order the rows come in, and its keys the model is shown alike', async () => {
    const turnOf: ChatbotValueReadTurn = { appId: 'a', channelId: 'c', keptMemoryId: null, taskId: null, personId: null, personAlone: false };
    const item = (itemKey: string) => ({
      id: itemKey, appId: 'a', scope: 'CHANNEL', taskId: null, channelId: 'c', memoryId: null, userId: null, key: 'items', itemKey,
      shape: 'LIST_ITEM', shared: false, value: itemKey.toUpperCase(), isEncrypted: false, logNextSeq: null, updatedAt: new Date(0),
    });
    // The rows in an order no sort would give: the reader's own sort, not the query's, decides. `Tram` and `fado` are where
    // code units and a collation (`localeCompare`, en_US) disagree.
    const rows = ['fado', 'Tram', '2', '10'].map(item);
    const stub = { chatbotValue: { findMany: async () => rows } } as unknown as Prisma.TransactionClient;
    const view = await readTurnValueWords(stub, turnOf, [{ word: 'channel', key: 'items' }], () => 'locked');
    expect((view.channel?.items as Array<{ key: string }>).map(i => i.key)).toEqual(['10', '2', 'Tram', 'fado']);
    const keys = await chatbotValueListKeys(stub, { ...turnOf, channelId: 'c' } as never, [
      { name: 'channel.items', key: 'items', place: { appId: 'a', scope: 'CHANNEL', taskId: null, channelId: 'c', memoryId: null, userId: null, shared: null } as never },
    ]);
    expect(keys.get('channel.items')).toEqual(['10', '2', 'Tram', 'fado']);
  });

  it('F1 (real rows): an upper-case item key reads before a lower-case one, as code units order them', async () => {
    const chat = await anaSavesEverything();
    await db.chatbotValue.updateMany({ where: { key: 'items', itemKey: 'tram' }, data: { itemKey: 'Tram' } });
    expect(read(await promptFor(ana.id, chat.chatId), 'items')).toBe('Tram:Tram,fado:Fado,');
  });

  it('F1 (log): a log whose entries are not strictly ascending by seq is read as absent and named by its field', async () => {
    const chat = await anaSavesEverything();
    const row = await db.chatbotValue.findFirstOrThrow({ where: { key: 'weight', userId: ana.id } });
    const { entries } = row.value as { entries: unknown[] };
    await db.chatbotValue.update({ where: { id: row.id }, data: { value: { entries: [...entries].reverse() } as never } });
    const error = vi.spyOn(log, 'error');
    const prompt = await promptFor(ana.id, chat.chatId);
    expect([read(prompt, 'weight'), read(prompt, 'age')]).toEqual(['', '30']);
    expect(error.mock.calls.map(([f]) => f)).toContainEqual({ event: 'chatbot_value_log_malformed', word: 'user', key: 'weight', reason: 'seq not strictly ascending' });
  });

  it('F2: a hidden authored field is said only for a word the template names, in any form, and never by value', async () => {
    const chat = await anaSavesEverything();
    await db.node.create({
      data: {
        id: generateId(), memoryId: chat.memoryId, loc: 'data', name: 'data', nodeType: 'info',
        data: { memoryWideKeys: ['user', 'app', 'channel'], user: { age: 'NODE-secret-age' }, app: { plan: 'NODE-secret-plan' }, channel: { topic: 'NODE-secret-topic' } },
      },
    });
    const words = turnValueWords(tx(), chat, { speakerId: ana.id, admittedForUserId: null, personId: ana.id });
    const warn = vi.spyOn(log, 'warn');
    const out = await compileTemplate('a={{user.age}};b={{industry}}', null, chat.memoryId, db, {}, ana.id, { valueWords: words });
    expect(out).toBe('a=30;b=');
    expect(shadowsOf(warn.mock.calls)).toEqual(['user']); // not app or channel, which the template does not name
    warn.mockClear();
    await compileTemplate('{{#app}}x{{/app}};{{channel}}', null, chat.memoryId, db, {}, ana.id, { valueWords: words });
    expect(shadowsOf(warn.mock.calls).sort()).toEqual(['app', 'channel']); // a section and the whole word name it too
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/NODE-secret/);
    // George P3: the dedupe is per memory too. The same word hiding a field in another memory is said again, once.
    const other = await start(ana.id, 'private');
    await db.node.create({
      data: { id: generateId(), memoryId: other.memoryId, loc: 'data', name: 'data', nodeType: 'info', data: { user: { age: 'NODE-secret-age' } } },
    });
    warn.mockClear();
    await compileTemplate('a={{user.age}}', null, other.memoryId, db, {}, ana.id, {});
    await compileTemplate('a={{user.age}}', null, chat.memoryId, db, {}, ana.id, {});
    const again = warn.mock.calls.map(([f]) => f as { event?: string; word?: string; memoryId?: string })
      .filter(f => f.event === 'template_value_word_shadows_authored_field');
    expect(again.map(f => [f.word, f.memoryId])).toEqual([['user', other.memoryId]]);
  });

  describe('F3: a value that cannot be read is absent; a failure of the read itself throws', () => {
    async function corruptAge() {
      const chat = await start(ana.id, 'private');
      await db.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
      sessionKeyCache.set('chat-6332r-f3', chat.memoryId, parseDataKey(Buffer.alloc(32, 9).toString('base64')), { memoryClass: 'private' });
      await turn(ana.id, chat.chatId, { 'user.age': 44 });
      await db.chatbotValue.updateMany({ where: { key: 'age', userId: ana.id, memoryId: chat.memoryId }, data: { value: { __enc: 'not-a-sealed-value' } } });
      return chat;
    }
    const condition = (c: unknown, valueWords: Parameters<typeof evaluateEdgeCondition>[0]['valueWords']) =>
      evaluateEdgeCondition({ condition: c as never, edge: { id: 'e', sourceNodeUrn: 'e' }, memoryLayers: [], agent: {}, valueWords });

    it('an unreadable value reads as never saved: a rule on it is not taken, and its negation is (the accepted cost)', async () => {
      const chat = await corruptAge();
      vi.spyOn(log, 'error');
      const words = turnValueWords(tx(), chat, { speakerId: ana.id, admittedForUserId: null, personId: ana.id });
      expect(await condition({ '==': [{ var: 'user.age' }, 44] }, words)).toEqual({ ok: true, fired: false });
      // `!user.age` fires on a corrupt value as on a missing one: a chatbot cannot tell them apart, and the corrupt row is
      // logged (`chatbot_value_unopenable`) for the operators instead.
      expect(await condition({ '!': { var: 'user.age' } }, words)).toEqual({ ok: true, fired: true });
    });

    it('a value whose memory key is not open reads as absent, and reads again once the key is open', async () => {
      const chat = await start(ana.id, 'private');
      await db.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
      const key = parseDataKey(Buffer.alloc(32, 7).toString('base64'));
      sessionKeyCache.set('chat-6332r-f3l', chat.memoryId, key, { memoryClass: 'private' });
      await turn(ana.id, chat.chatId, { 'user.age': 44 });
      sessionKeyCache.clear();
      const words = () => turnValueWords(tx(), chat, { speakerId: ana.id, admittedForUserId: null, personId: ana.id });
      expect(await condition({ '==': [{ var: 'user.age' }, 44] }, words())).toEqual({ ok: true, fired: false });
      sessionKeyCache.set('chat-6332r-f3l', chat.memoryId, key, { memoryClass: 'private' });
      expect(await condition({ '==': [{ var: 'user.age' }, 44] }, words())).toEqual({ ok: true, fired: true });
    });

    it('a reader that fails (the database) fails the condition and the prompt, never reads as empty', async () => {
      const failing = async () => { throw new Error('db-down-6332r'); };
      await expect(condition({ '!': { var: 'user.age' } }, failing)).rejects.toThrow('db-down-6332r');
      const chat = await start(ana.id);
      await expect(compileTemplate('a={{user.age}}', null, chat.memoryId, db, {}, ana.id, { valueWords: failing })).rejects.toThrow('db-down-6332r');
    });
  });

  describe('F4: the read\'s narrowing is ANDed with the access filter; a removed item is not read', () => {
    it('a narrowing that names more than the turn may read gets nothing more (Ana not alone: her unshared value stays out)', async () => {
      const chat = await anaSavesEverything();
      const asTurn = (personAlone: boolean): ChatbotValueReadTurn => ({ appId, channelId: chat.channelId, keptMemoryId: null, taskId: null, personId: ana.id, personAlone });
      // The narrowing has its own OR, as the access filter does: spread over it, it would replace the access places.
      const narrowing = { OR: [{ key: 'age' }, { key: 'topic', channelId: { not: chat.channelId } }] };
      expect(await readChatbotValues(db, { kind: 'turn', turn: asTurn(false) }, narrowing)).toEqual([]);
      // The control: alone, her unshared value is read through the same narrowing.
      expect((await readChatbotValues(db, { kind: 'turn', turn: asTurn(true) }, narrowing)).map(r => r.key)).toEqual(['age']);
    });

    it('a list item no longer stored is not read, and the others still are', async () => {
      // Slice A has no product path that removes one item (A2 never removes; the turn tool has no remove): the only way a
      // row goes is a DELETE (A4's erasure and removals), and the table has no column that could leave a tombstone behind.
      const columns = await db.$queryRaw<Array<{ column_name: string }>>`SELECT column_name FROM information_schema.columns WHERE table_name = 'chatbot_values'`;
      expect(columns.length).toBeGreaterThan(0);
      expect(columns.map(c => c.column_name).filter(c => /delet|remov|tomb|archiv/i.test(c))).toEqual([]);
      const chat = await anaSavesEverything();
      expect((await db.chatbotValue.deleteMany({ where: { key: 'items', itemKey: 'tram' } })).count).toBe(1);
      expect(read(await promptFor(ana.id, chat.chatId), 'items')).toBe('fado:Fado,');
    });
  });
});
