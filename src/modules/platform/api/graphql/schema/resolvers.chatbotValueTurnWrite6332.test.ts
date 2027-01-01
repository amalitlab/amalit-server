/**
 * amalit-server#6332 A2: a chat turn saves what its stage declares in the chatbot's value store (`chatbot_values`), at the
 * place the field's words name, and reports every value it did not save with its field name and reason, never the value
 * (hrn:node:hadronmemory.com:specs:cor:cht:010:02). Driven through the real `processChatResponse` on a real database.
 *
 * Acceptance pins of the issue body: 1, 3 (write side), 4, 5, 6, 7, 8, 9, 10, 19, 20, 21, 22 (the people-in-the-chat set,
 * with Victor's three cases) and 24(c). The read side (A3) is not here: until A3 no template reads these rows.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { parseDataKey } from '../../../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey, encryptNodeFieldsWithKey, isAuthenticatedDataEnvelope } from '../../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { CHATBOT_VALUE_LIMITS } from '../../../lib/chatbotValues/fields.js';
import { chatbotValueLockNames, saveChatbotValueInTurn } from '../../../lib/chatbotValues/store.js';
import { PrismaClient } from '../../../../../generated/prisma/index.js';

let org: { id: string; urn: string };
let ana: { id: string };
let ben: { id: string };
let cy: { id: string };
let agentId: string;
let systemMemoryId: string;
let appId: string;

const ctxFor = (userId: string): Context => ({ workerCredential: null, db, roles: ['READER'], userId });

/** The scope stage: one field of each word and store, and the names that cannot be saved. */
const SCOPE_FIELDS = [
  { field: 'app.plan' },
  { field: 'task.goal' },
  { field: 'channel.topic' },
  { field: 'industry' },
  { field: 'user.age', shape: 'number' },
  { field: 'user.nickname', shared: true },
  { field: 'channel.user.mood' },
  { field: 'channel.items', store: 'list' },
  { field: 'channel.notes', store: 'log' },
  { field: 'memory.region' },
  { field: 'hrn:appvalue:org-6332:app:plan' },
  { field: 'user.diet.kind' },
  { field: 'app.user' },
  { field: 'channel.User' },
  { field: 'app.user.age' },
];

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-6332', urn: 'org-6332' } });
  const admin = await db.user.create({ data: { handle: 'admin-6332', roles: ['ADMIN'] } });
  ana = await db.user.create({ data: { handle: 'ana-6332', roles: ['READER'] } });
  ben = await db.user.create({ data: { handle: 'ben-6332', roles: ['READER'] } });
  cy = await db.user.create({ data: { handle: 'cy-6332', roles: ['READER'] } });
  for (const u of [admin, ana, ben, cy]) {
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: u === admin ? 'ADMIN' : 'CONTRIBUTOR' } });
  }
  const created = await resolvers.Mutation.createAgent(
    {}, { orgRef: org.id, name: 'values-agent', visibility: 'ORGANIZATION' },
    { db, roles: ['ADMIN'], userId: admin.id },
  );
  agentId = created.id;
  systemMemoryId = created.systemMemoryId!;
  const app = await db.app.create({
    data: { id: generateId(), name: 'values-app', urn: `${org.urn}:values-app`, organizationId: org.id, appAgents: { create: { agentId } } },
  });
  appId = app.id;
  for (const u of [ana, ben, cy]) await db.appMember.create({ data: { appId, userId: u.id, role: 'member' } });
  const nodes: Array<{ loc: string; data?: unknown; content?: string }> = [
    { loc: 'config', data: {} },
    { loc: 'conversations' },
    { loc: 'conversations:intake', data: { stageOrder: ['scope', 'detail'], isSetup: false } },
    { loc: 'conversations:intake:scope', data: { promptRef: 'prompts:intake:scope', extractionSpec: SCOPE_FIELDS } },
    // A second stage that declares `user.age` as shared, where the first does not (acceptance 21).
    { loc: 'conversations:intake:detail', data: { promptRef: 'prompts:intake:scope', extractionSpec: [{ field: 'user.age', shared: true }] } },
    { loc: 'prompts' },
    { loc: 'prompts:intake' },
    { loc: 'prompts:intake:scope', content: 'Ask about the trip.' },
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

afterEach(() => sessionKeyCache.clear());

async function start(userId: string, scope: 'shared' | 'private' = 'shared') {
  const out = await resolvers.Mutation.startChat({}, { agentRef: agentId, scope, appRef: appId }, ctxFor(userId));
  const root = await chatNodeByLocOrThrow(db, out.chatId);
  const channel = await db.channel.findUniqueOrThrow({ where: { chatRootNodeId: root.id }, select: { id: true } });
  return { chatId: out.chatId, memoryId: root.memoryId, loc: root.loc, channelId: channel.id };
}

type Unsaved = Array<{ field: string; reason: string }>;
async function turn(userId: string, chatId: string, data: Record<string, unknown>, nextStage = 'scope') {
  const out = await resolvers.Mutation.processChatResponse(
    {}, { chatId, toolResponse: { message: 'reply-6332', data, next_stage: nextStage, onTrack: true } }, ctxFor(userId),
  ) as { displayMessage?: string; unsavedValues: Unsaved };
  return out;
}

const reasons = (unsaved: Unsaved) => Object.fromEntries(unsaved.map(u => [u.field, u.reason]));

const rows = () => db.chatbotValue.findMany({
  where: { appId },
  select: { scope: true, channelId: true, memoryId: true, userId: true, key: true, itemKey: true, shape: true, shared: true, value: true, isEncrypted: true, logNextSeq: true },
  orderBy: [{ key: 'asc' }, { itemKey: 'asc' }, { userId: 'asc' }],
});

async function lastAssistantData(chat: { memoryId: string; loc: string }) {
  const msgs = await db.node.findMany({ where: { memoryId: chat.memoryId, loc: { startsWith: `${chat.loc}:messages:` } }, orderBy: { seq: 'desc' } });
  return msgs.find(m => m.loc.endsWith('-assistant'))?.data as Record<string, unknown> | undefined;
}

async function addMember(channelId: string, userId: string) {
  await db.channelMember.create({ data: { channelId, userId } });
}

describe('#6332 A2 acceptance 1: a turn writes store rows and no node', () => {
  it('the data node is unchanged and no node but the messages is written', async () => {
    const chat = await start(ana.id);
    const dataNode = await db.node.create({
      data: { id: generateId(), memoryId: chat.memoryId, loc: 'data', name: 'data', nodeType: 'info', data: { authored: 'by-hand' } },
    });
    const revisionsBefore = await db.nodeRevision.count({ where: { nodeId: dataNode.id } });
    const nodesBefore = new Set((await db.node.findMany({ where: { memoryId: chat.memoryId }, select: { id: true } })).map(n => n.id));

    const out = await turn(ana.id, chat.chatId, { 'channel.topic': 'Lisbon', 'user.age': 30, industry: 'farming' });

    expect(out.unsavedValues).toEqual([]);
    const after = await db.node.findUniqueOrThrow({ where: { id: dataNode.id } });
    expect(after).toMatchObject({ data: { authored: 'by-hand' }, content: dataNode.content, updatedAt: dataNode.updatedAt });
    expect(await db.nodeRevision.count({ where: { nodeId: dataNode.id } })).toBe(revisionsBefore);
    const added = (await db.node.findMany({ where: { memoryId: chat.memoryId }, select: { id: true, loc: true } })).filter(n => !nodesBefore.has(n.id));
    expect(added.every(n => n.loc.startsWith(`${chat.loc}:messages:`))).toBe(true);
    expect((await rows()).map(r => [r.key, r.scope, r.userId, r.value])).toEqual([
      ['age', 'APP', ana.id, 30],
      ['industry', 'CHANNEL', null, 'farming'],
      ['topic', 'CHANNEL', null, 'Lisbon'],
    ]);
  });

  it('a memory with no data node gets none', async () => {
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'channel.topic': 'Lisbon' });
    expect(await db.node.count({ where: { memoryId: chat.memoryId, loc: 'data' } })).toBe(0);
  });
});

describe('#6332 A2 acceptance 3 and 4: about which person, and only from their own words', () => {
  it('alone: a bare answer is about the speaker, unshared by default', async () => {
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'user.age': 30, 'user.nickname': 'Annie' });
    expect((await rows()).map(r => [r.key, r.userId, r.shared])).toEqual([['age', ana.id, false], ['nickname', ana.id, true]]);
  });

  it('with two people, a member\'s handle saves under that account, and an unshared value only about the speaker', async () => {
    const chat = await start(ana.id);
    await addMember(chat.channelId, ben.id);
    const out = await turn(ana.id, chat.chatId, {
      'user.age': { person: '@ana-6332', value: 30 },
      'user.nickname': { person: '@BEN-6332', value: 'Benny' },
      'channel.user.mood': { person: '@ben-6332', value: 'tired' },
    });
    expect(reasons(out.unsavedValues)).toEqual({ 'channel.user.mood': 'NOT_OWN_WORDS' });
    expect((await rows()).map(r => [r.key, r.userId, r.shared])).toEqual([['age', ana.id, false], ['nickname', ben.id, true]]);
  });

  it('a non-member\'s handle, an unknown handle and an unnamed person save nothing, and the record never holds the value', async () => {
    const chat = await start(ana.id);
    await addMember(chat.channelId, ben.id);
    const out = await turn(ana.id, chat.chatId, {
      'user.age': { person: '@cy-6332', value: 'SECRET-AGE-41' },
      'user.nickname': { person: '@nobody', value: 'SECRET-NICK' },
      'channel.user.mood': 'SECRET-MOOD',
    });
    expect(reasons(out.unsavedValues)).toEqual({ 'user.age': 'NOT_IN_CHAT', 'user.nickname': 'NOT_IN_CHAT', 'channel.user.mood': 'PERSON_NOT_NAMED' });
    expect(await rows()).toEqual([]);
    const stored = await lastAssistantData(chat);
    expect(stored?.unsavedValues).toEqual(out.unsavedValues);
    for (const record of [JSON.stringify(out.unsavedValues), JSON.stringify(stored)]) expect(record).not.toMatch(/SECRET/);
  });

  it('the speaker, not the chat\'s starter, is whose own words the turn holds', async () => {
    const chat = await start(ana.id);
    await addMember(chat.channelId, ben.id);
    const out = await turn(ben.id, chat.chatId, { 'user.age': { person: '@ben-6332', value: 50 }, 'user.nickname': { person: '@ana-6332', value: 'A' } });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).map(r => [r.key, r.userId, r.shared])).toEqual([['age', ben.id, false], ['nickname', ana.id, true]]);
  });
});

describe('#6332 A2 acceptance 5: a chat outside the App\'s shared memory', () => {
  it('channel. and user. rows are kept with that memory; app. and task. are not saved and reported', async () => {
    const chat = await start(ana.id, 'private');
    const out = await turn(ana.id, chat.chatId, { 'app.plan': 'gold', 'task.goal': 'win', 'channel.topic': 'Porto', 'user.age': 30 });
    expect(reasons(out.unsavedValues)).toEqual({ 'app.plan': 'APP_OUTSIDE_SHARED_MEMORY', 'task.goal': 'TASK_OUTSIDE_SHARED_MEMORY' });
    expect((await rows()).map(r => [r.key, r.scope, r.memoryId, r.channelId, r.userId])).toEqual([
      ['age', 'APP', chat.memoryId, null, ana.id],
      ['topic', 'CHANNEL', chat.memoryId, chat.channelId, null],
    ]);
  });

  it('in the App\'s shared memory, app. is saved with no memory, and task. has no task until #6854', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'app.plan': 'gold', 'task.goal': 'win' });
    expect(reasons(out.unsavedValues)).toEqual({ 'task.goal': 'NO_TASK' });
    expect((await rows()).map(r => [r.key, r.scope, r.memoryId, r.channelId])).toEqual([['plan', 'APP', null, null]]);
  });
});

describe('#6332 A2 acceptance 6 and 24(c): an encrypted memory', () => {
  const key = parseDataKey(Buffer.alloc(32, 7).toString('base64'));

  async function encryptedPrivateChat() {
    const chat = await start(ana.id, 'private');
    await db.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
    sessionKeyCache.set('chat-6332', chat.memoryId, key, { memoryClass: 'private' });
    return chat;
  }

  it('the stored value is ciphertext, isEncrypted is set, and the key opens it', async () => {
    const chat = await encryptedPrivateChat();
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': 'PLAIN-TOPIC', 'user.age': 30 });
    expect(out.unsavedValues).toEqual([]);
    const stored = await rows();
    expect(stored).toHaveLength(2);
    for (const r of stored) {
      expect(r.isEncrypted).toBe(true);
      expect(isAuthenticatedDataEnvelope(r.value, key)).toBe(true);
      expect(JSON.stringify(r.value)).not.toContain('PLAIN-TOPIC');
    }
    const topic = stored.find(r => r.key === 'topic')!;
    expect(decryptNodeFieldsWithKey({ data: topic.value }, key).data).toBe('PLAIN-TOPIC');
  });

  it('a locked memory saves nothing: the turn is refused before any value (the value-level MEMORY_LOCKED is pinned in chatbotValueTurnSave6332)', async () => {
    const chat = await encryptedPrivateChat();
    sessionKeyCache.clear();
    await expect(turn(ana.id, chat.chatId, { 'channel.topic': 'Porto' })).rejects.toThrow();
    expect(await rows()).toEqual([]);
  });

  const sealing = {
    seal: (v: unknown) => encryptNodeFieldsWithKey({ data: v }, key).data as never,
    open: (stored: unknown) => decryptNodeFieldsWithKey({ data: stored }, key).data,
  };
  const write = (chat: { memoryId: string; channelId: string }, value: unknown) => ({
    place: { appId, scope: 'CHANNEL' as const, taskId: null, channelId: chat.channelId, memoryId: chat.memoryId, userId: null, shared: null },
    key: 'topic', store: 'single' as const, item: null, value,
    chat: { channelId: chat.channelId, keptMemoryId: chat.memoryId },
    writer: { agentId, workerId: null, userId: ana.id },
  });

  it('MEMORY_LOCKED: a value kept with an encrypted memory whose key is not open is not saved', async () => {
    const chat = await start(ana.id, 'private');
    await db.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
    const result = await db.$transaction(tx => saveChatbotValueInTurn(tx, write(chat, 'Porto'), () => 'locked'));
    expect(result).toEqual({ refused: 'MEMORY_LOCKED' });
    expect(await rows()).toEqual([]);
  });

  it('24(c): a save racing the encryption flag waits on the memory row, then sees the flag and seals', async () => {
    const chat = await start(ana.id, 'private');
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let locked!: () => void;
    const rowTaken = new Promise<void>(r => { locked = r; });
    // What encryptMemory does: take the memory row, flip the flag, commit.
    const flip = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${chat.memoryId} FOR UPDATE`;
      locked();
      await held;
      await tx.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
    }, { timeout: 30_000 });
    // QA P3 on #9482 (Cameron): the save starts only once the flip holds the row. Started together, the save could take
    // its FOR SHARE first, the flip would be the waiter, and the value would commit unsealed.
    await rowTaken;
    const saving = db.$transaction(tx => saveChatbotValueInTurn(tx, write(chat, 'RACE-TOPIC'), () => sealing), { timeout: 30_000 });
    await waitForLockWaitersOfType(db, 'transactionid');
    release();
    await flip;
    expect(await saving).toEqual({ saved: true });
    const [row] = await rows();
    expect(row.isEncrypted).toBe(true);
    expect(isAuthenticatedDataEnvelope(row.value, key)).toBe(true);
    expect(JSON.stringify(row.value)).not.toContain('RACE-TOPIC');
  });
});

describe('#6332 A2 acceptance 7, 19, 20, 21: what cannot be saved is reported, and the reply still goes back', () => {
  it('every name that cannot be saved is listed with its reason; the turn returns its reply', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, {
      'memory.region': 'EU',
      'hrn:appvalue:org-6332:app:plan': 'gold',
      'user.diet.kind': 'vegan',
      'app.user': 'x',
      'channel.User': 'x',
      'app.user.age': 3,
      undeclared: 'x',
      'channel.topic': 'kept',
    });
    expect(out.displayMessage).toBe('reply-6332');
    expect(reasons(out.unsavedValues)).toEqual({
      'memory.region': 'UNKNOWN_WORD',
      'hrn:appvalue:org-6332:app:plan': 'UNKNOWN_WORD',
      'user.diet.kind': 'BAD_KEY',
      'app.user': 'BAD_KEY',
      'channel.User': 'BAD_KEY',
      'app.user.age': 'UNKNOWN_WORD',
      undeclared: 'NOT_DECLARED',
    });
    // Nothing lands in another place: the one saveable value is the only row.
    expect((await rows()).map(r => r.key)).toEqual(['topic']);
  });

  it('a null answer is nothing said: neither saved nor reported', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': null });
    expect(out.unsavedValues).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('21: a second stage that declares the name shared saves nothing, and the first value stays unshared', async () => {
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'user.age': 30 }, 'detail');
    const out = await turn(ana.id, chat.chatId, { 'user.age': 31 }, 'detail');
    expect(reasons(out.unsavedValues)).toEqual({ 'user.age': 'SHAPE_OR_SETTING_CONFLICT' });
    expect((await rows()).map(r => [r.key, r.shared, r.value])).toEqual([['age', false, 30]]);
  });
});

describe('#6332 A2 acceptance 8: a list', () => {
  it('"new" makes the key, no item lands in the active one, a key not shown is refused', async () => {
    const chat = await start(ana.id);
    expect((await turn(ana.id, chat.chatId, { 'channel.items': { item: 'new', value: 'Paris trip' } })).unsavedValues).toEqual([]);
    const made = (await rows()).filter(r => r.key === 'items');
    expect(made.map(r => r.itemKey)).toEqual(['paris-trip']);

    // The item being talked about is the one just made.
    expect((await turn(ana.id, chat.chatId, { 'channel.items': 'Paris trip, two nights' })).unsavedValues).toEqual([]);
    expect((await rows()).filter(r => r.key === 'items').map(r => [r.itemKey, r.value])).toEqual([['paris-trip', 'Paris trip, two nights']]);

    const invented = await turn(ana.id, chat.chatId, { 'channel.items': { item: 'rome-trip', value: 'Rome' } });
    expect(reasons(invented.unsavedValues)).toEqual({ 'channel.items': 'INVENTED_ITEM_KEY' });
    const dotted = await turn(ana.id, chat.chatId, { 'channel.items': { item: 'paris.trip', value: 'x' } });
    expect(reasons(dotted.unsavedValues)).toEqual({ 'channel.items': 'INVENTED_ITEM_KEY' });
    expect((await rows()).filter(r => r.key === 'items')).toHaveLength(1);
  });

  it('no item named and none being talked about saves nothing', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.items': 'Paris' });
    expect(reasons(out.unsavedValues)).toEqual({ 'channel.items': 'INVENTED_ITEM_KEY' });
    expect(await rows()).toEqual([]);
  });

  it('the model is shown the list\'s keys and "new"', async () => {
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'channel.items': { item: 'new', value: 'Paris trip' } });
    const sent = await resolvers.Mutation.sendChatMessage({}, { chatId: chat.chatId, userMessage: 'and Rome?' }, ctxFor(ana.id)) as { tools: Array<{ parameters: { properties: { data: { properties: Record<string, { properties?: { item?: { enum: string[] } } }> } } } }> };
    const items = sent.tools[0].parameters.properties.data.properties['channel.items'];
    expect(items.properties?.item?.enum).toEqual(['paris-trip', 'new']);
  });
});

describe('#6332 A2 acceptance 9: a log', () => {
  it('numbers 1, 2, 3; after entry 2 is deleted the next is 4', async () => {
    const chat = await start(ana.id);
    for (const note of ['one', 'two', 'three']) await turn(ana.id, chat.chatId, { 'channel.notes': note });
    const [log] = await rows();
    const entries = (log.value as { entries: Array<{ seq: number; value: unknown; at: string }> }).entries;
    expect(entries.map(e => [e.seq, e.value])).toEqual([[1, 'one'], [2, 'two'], [3, 'three']]);
    expect(log.logNextSeq).toBe(4);
    await db.chatbotValue.updateMany({ where: { appId, key: 'notes' }, data: { value: { entries: entries.filter(e => e.seq !== 2) } as never } });
    await turn(ana.id, chat.chatId, { 'channel.notes': 'four' });
    const [after] = await rows();
    expect((after.value as { entries: Array<{ seq: number }> }).entries.map(e => e.seq)).toEqual([1, 3, 4]);
    expect(after.logNextSeq).toBe(5);
  });
});

describe('#6332 A2 acceptance 10: limits, never cut', () => {
  it('a value over 16 KiB is not saved and is reported', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': 'x'.repeat(CHATBOT_VALUE_LIMITS.valueBytes) });
    expect(reasons(out.unsavedValues)).toEqual({ 'channel.topic': 'OVER_LIMIT' });
    expect(await rows()).toEqual([]);
  });

  it('a turn saves at most 50 values; the rest are reported', async () => {
    const many = Array.from({ length: CHATBOT_VALUE_LIMITS.valuesPerTurn + 2 }, (_, i) => ({ field: `channel.f${i}` }));
    await db.node.update({
      where: { loc_memoryId: { loc: 'conversations:intake:scope', memoryId: systemMemoryId } },
      data: { data: { promptRef: 'prompts:intake:scope', extractionSpec: many } },
    });
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, Object.fromEntries(many.map((f, i) => [f.field, i])));
    expect(out.unsavedValues.map(u => u.reason)).toEqual(['OVER_LIMIT', 'OVER_LIMIT']);
    expect(await db.chatbotValue.count({ where: { appId } })).toBe(CHATBOT_VALUE_LIMITS.valuesPerTurn);
  });

  it('a full list refuses a new item, a full log refuses an entry', async () => {
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'channel.items': { item: 'new', value: 'first' }, 'channel.notes': 'first' });
    const listRow = (await db.chatbotValue.findFirstOrThrow({ where: { appId, key: 'items' } }));
    await db.chatbotValue.createMany({
      data: Array.from({ length: CHATBOT_VALUE_LIMITS.listItems - 1 }, (_, i) => ({
        appId, scope: 'CHANNEL' as const, channelId: chat.channelId, key: 'items', itemKey: `i${i}`, shape: 'LIST_ITEM' as const, value: i, writtenByKind: listRow.writtenByKind,
      })),
    });
    const full = Array.from({ length: CHATBOT_VALUE_LIMITS.logEntries }, (_, i) => ({ seq: i + 1, at: new Date().toISOString(), value: i }));
    await db.chatbotValue.updateMany({ where: { appId, key: 'notes' }, data: { value: { entries: full }, logNextSeq: full.length + 1 } });
    const out = await turn(ana.id, chat.chatId, { 'channel.items': { item: 'new', value: 'one more' }, 'channel.notes': 'one more' });
    expect(reasons(out.unsavedValues)).toEqual({ 'channel.items': 'OVER_LIMIT', 'channel.notes': 'OVER_LIMIT' });
    expect(await db.chatbotValue.count({ where: { appId, key: 'items' } })).toBe(CHATBOT_VALUE_LIMITS.listItems);
  });
});

describe('#6332 A2 acceptance 22: who is in the chat, until #8889 and #8891', () => {
  async function postAs(chat: { memoryId: string; loc: string }, n: number, who: { createdBy?: string; forUserId?: string }) {
    await db.node.create({
      data: {
        id: generateId(), memoryId: chat.memoryId, loc: `${chat.loc}:messages:${900 + n}-user`, name: `${900 + n}-user`, nodeType: 'record',
        content: 'hello', createdBy: who.createdBy ?? null,
        data: { role: 'user', ...(who.forUserId ? { sentByApp: { appId, forUserId: who.forUserId } } : {}) },
      },
    });
  }

  it('a person who posted without being a member makes the chat one of several: a bare personal answer saves nothing', async () => {
    const chat = await start(ana.id);
    await postAs(chat, 1, { createdBy: ben.id });
    const out = await turn(ana.id, chat.chatId, { 'user.age': 30 });
    expect(reasons(out.unsavedValues)).toEqual({ 'user.age': 'PERSON_NOT_NAMED' });
    // The poster is not a member, so nothing may be about them either.
    const named = await turn(ana.id, chat.chatId, { 'user.nickname': { person: '@ben-6332', value: 'B' } });
    expect(reasons(named.unsavedValues)).toEqual({ 'user.nickname': 'NOT_IN_CHAT' });
    expect(await rows()).toEqual([]);
  });

  it('an earlier key turn for someone else counts that person, and a deleted message still counts', async () => {
    const chat = await start(ana.id);
    await postAs(chat, 1, { forUserId: cy.id });
    expect(reasons((await turn(ana.id, chat.chatId, { 'user.age': 30 })).unsavedValues)).toEqual({ 'user.age': 'PERSON_NOT_NAMED' });

    const other = await start(ana.id);
    await postAs(other, 2, { createdBy: ben.id });
    await db.node.updateMany({ where: { memoryId: other.memoryId, loc: `${other.loc}:messages:902-user` }, data: { deletedAt: new Date() } });
    expect(reasons((await turn(ana.id, other.chatId, { 'user.age': 30 })).unsavedValues)).toEqual({ 'user.age': 'PERSON_NOT_NAMED' });
  });

  it('a message of nobody known counts as one more person', async () => {
    const chat = await start(ana.id);
    await postAs(chat, 1, {});
    expect(reasons((await turn(ana.id, chat.chatId, { 'user.age': 30 })).unsavedValues)).toEqual({ 'user.age': 'PERSON_NOT_NAMED' });
  });

  // LOCAL P3 on #9482 (George): the speaker always counts as in the chat, so a speaker who is not a member is held off by
  // the place's member check alone.
  it('a sole speaker who is not a member of the channel saves nothing about herself', async () => {
    const chat = await start(ana.id);
    await db.channelMember.deleteMany({ where: { channelId: chat.channelId, userId: ana.id } });
    const out = await turn(ana.id, chat.chatId, { 'user.age': 30 });
    expect(reasons(out.unsavedValues)).toEqual({ 'user.age': 'NOT_IN_CHAT' });
    expect(await rows()).toEqual([]);
  });

  // LOCAL P2 on #9482 (George): a turn's read shows a person's unshared values only while she is alone, and a message of
  // nobody known ends "alone". Here what the read decides is the list keys the model is shown.
  it('a message of nobody known hides her unshared list items from the model', async () => {
    await db.node.update({
      where: { loc_memoryId: { loc: 'conversations:intake:scope', memoryId: systemMemoryId } },
      data: { data: { promptRef: 'prompts:intake:scope', extractionSpec: [{ field: 'user.items', store: 'list' }] } as never },
    });
    const chat = await start(ana.id);
    expect((await turn(ana.id, chat.chatId, { 'user.items': { item: 'new', value: 'Secret trip' } })).unsavedValues).toEqual([]);
    expect((await rows()).filter(r => r.shape === 'LIST_ITEM').map(r => [r.userId, r.itemKey, r.shared])).toEqual([[ana.id, 'secret-trip', false]]);
    type Tools = { tools: Array<{ parameters: { properties: { data: { properties: Record<string, { properties?: { item?: { enum: string[] } } }> } } } }> };
    const shown = async () => {
      const sent = await resolvers.Mutation.sendChatMessage({}, { chatId: chat.chatId, userMessage: 'and?' }, ctxFor(ana.id)) as Tools;
      return sent.tools[0].parameters.properties.data.properties['user.items'].properties?.item?.enum;
    };
    expect(await shown()).toEqual(['secret-trip', 'new']);
    await postAs(chat, 1, {});
    expect(await shown()).toEqual(['new']);
  });

  it('one person, the Agent\'s replies and nobody else: alone, so the bare answer is saved about her', async () => {
    const chat = await start(ana.id);
    await resolvers.Mutation.sendChatMessage({}, { chatId: chat.chatId, userMessage: 'hi' }, ctxFor(ana.id));
    await turn(ana.id, chat.chatId, { 'channel.topic': 'first' });
    const out = await turn(ana.id, chat.chatId, { 'user.age': 30 });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).find(r => r.key === 'age')).toMatchObject({ userId: ana.id, shared: false });
  });
});

describe('#6332 A2 who saved a value (#915, cor:dmo:010:01 on the value rows)', () => {
  it('the first saver is kept, the last saver stamped, and the writer is the turn\'s Agent', async () => {
    const chat = await start(ana.id);
    await addMember(chat.channelId, ben.id);
    await turn(ana.id, chat.chatId, { 'channel.topic': 'first' });
    await turn(ben.id, chat.chatId, { 'channel.topic': 'second' });
    const row = await db.chatbotValue.findFirstOrThrow({ where: { appId, key: 'topic' } });
    expect(row).toMatchObject({
      value: 'second', createdBy: ana.id, updatedBy: ben.id, writtenByKind: 'AGENT', writtenByAgentId: agentId, sourceChannelId: chat.channelId,
    });
  });
});

describe('#6332 A2 the BLIND fixes on #9482 (bf7f28aa)', () => {
  async function declare(extractionSpec: unknown[]) {
    await db.node.update({
      where: { loc_memoryId: { loc: 'conversations:intake:scope', memoryId: systemMemoryId } },
      data: { data: { promptRef: 'prompts:intake:scope', extractionSpec } as never },
    });
  }

  it('F2: a stored log that fails its shape check is NOT_STORED; the other values and the message still commit', async () => {
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'channel.notes': 'one' });
    await db.chatbotValue.updateMany({ where: { appId, key: 'notes' }, data: { value: { entries: 'not-a-list' } as never } });
    const out = await turn(ana.id, chat.chatId, { 'channel.notes': 'two', 'channel.topic': 'trains' });
    expect(out.displayMessage).toBe('reply-6332');
    expect(reasons(out.unsavedValues)).toEqual({ 'channel.notes': 'NOT_STORED' });
    expect((await rows()).filter(r => r.key === 'topic').map(r => r.value)).toEqual(['trains']);
    expect((await lastAssistantData(chat))?.unsavedValues).toEqual(out.unsavedValues);
  });

  it('F2 (delta): a value holding a NUL character is NOT_STORED before any write; the rest and the message commit', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': 'a\u0000b', 'app.plan': { nested: ['ok', 'x\u0000'] }, 'industry': 'rail', 'channel.notes': 'literal \\u0000 text' });
    expect(reasons(out.unsavedValues)).toEqual({ 'channel.topic': 'NOT_STORED', 'app.plan': 'NOT_STORED' });
    expect((await rows()).map(r => r.key).sort()).toEqual(['industry', 'notes']);
    expect((await lastAssistantData(chat))?.unsavedValues).toEqual(out.unsavedValues);
  });

  // SECURITY P2 on #9482 (Riana): a write the database itself refuses. The value's savepoint is rolled back (or the
  // message insert would fail on an aborted transaction), and the log line carries the code, never the value.
  it('F2: a row the database refuses is NOT_STORED; the rest and the message commit; the log never holds the value', async () => {
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_boom_6332() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.value::text LIKE '%BOOM-SECRET%' THEN RAISE EXCEPTION 'refused' USING ERRCODE = '23514'; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe('CREATE TRIGGER refuse_boom_6332 BEFORE INSERT OR UPDATE ON chatbot_values FOR EACH ROW EXECUTE FUNCTION refuse_boom_6332()');
    const warn = vi.spyOn(console, 'warn');
    try {
      const chat = await start(ana.id);
      const out = await turn(ana.id, chat.chatId, { 'channel.topic': 'BOOM-SECRET', industry: 'rail' });
      expect(reasons(out.unsavedValues)).toEqual({ 'channel.topic': 'NOT_STORED' });
      expect((await rows()).map(r => [r.key, r.value])).toEqual([['industry', 'rail']]);
      expect((await lastAssistantData(chat))?.unsavedValues).toEqual(out.unsavedValues);
      const logged = warn.mock.calls.map(c => c.map(String).join(' '));
      expect(logged.some(l => l.includes('chatbot_value.not_stored'))).toBe(true);
      expect(logged.join('\n')).not.toContain('BOOM-SECRET');
    } finally {
      warn.mockRestore();
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_boom_6332 ON chatbot_values');
      await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS refuse_boom_6332()');
    }
  });

  // LOCAL P2 on #9482 at ffbf54c4 (George): the up-front locks run in their own savepoint. A lock the database will not
  // grant in time (55P03) is undone alone: every planned value is NOT_STORED, and the message, written after on the same
  // transaction, still commits. Without the ROLLBACK TO the transaction is aborted and the turn fails. The turn runs on its
  // own client whose sessions carry a short lock_timeout (the #4806 way: nothing outside this client changes), while a
  // second transaction holds the advisory lock of app.plan.
  it('locks: a lock not granted in time reports every planned value NOT_STORED; the message commits; the log has no value', async () => {
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('options', '-c lock_timeout=300ms');
    const shortDb = new PrismaClient({ datasourceUrl: url.toString() });
    const warn = vi.spyOn(console, 'warn');
    let release = () => {};
    let holder: Promise<unknown> = Promise.resolve();
    try {
      const [{ lt }] = await shortDb.$queryRaw<Array<{ lt: string }>>`SELECT current_setting('lock_timeout') AS lt`;
      expect(lt, 'the pin must run with the short lock_timeout really in effect').toBe('300ms');
      const chat = await start(ana.id);
      const [name] = chatbotValueLockNames({
        place: { appId, scope: 'APP', taskId: null, channelId: null, memoryId: null, userId: null, shared: true },
        key: 'plan', store: 'single', chat: { channelId: chat.channelId, keptMemoryId: null },
      });
      const gate = new Promise<void>(r => { release = r; });
      let held = () => {};
      const isHeld = new Promise<void>(r => { held = r; });
      holder = db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
        held();
        await gate;
      }, { timeout: 30_000 });
      await isHeld;
      const out = await resolvers.Mutation.processChatResponse(
        {}, { chatId: chat.chatId, toolResponse: { message: 'reply-6332', data: { 'app.plan': 'LOCK-SECRET', 'channel.topic': 'trains' }, next_stage: 'scope', onTrack: true } },
        { ...ctxFor(ana.id), db: shortDb as unknown as typeof db },
      ) as { displayMessage?: string; unsavedValues: Unsaved };
      release();
      await holder;
      expect(out.displayMessage).toBe('reply-6332');
      expect(reasons(out.unsavedValues)).toEqual({ 'app.plan': 'NOT_STORED', 'channel.topic': 'NOT_STORED' });
      expect(await rows()).toEqual([]);
      expect((await lastAssistantData(chat))?.unsavedValues).toEqual(out.unsavedValues);
      const logged = warn.mock.calls.map(c => c.map(String).join(' '));
      expect(logged.filter(l => l.includes('chatbot_value.not_stored')).map(l => JSON.parse(l))).toEqual([
        { event: 'chatbot_value.not_stored', code: '55P03', at: 'locks' },
      ]);
      expect(logged.join('\n')).not.toContain('LOCK-SECRET');
    } finally {
      release();
      await holder.catch(() => undefined);
      warn.mockRestore();
      await shortDb.$disconnect();
    }
  });

  // The gate's condition on #6332 (from #9545's ruling): one shape per name per account, in the door.
  it('one shape per name per account: a list under a name already saved single is refused, about the same person', async () => {
    const chat = await start(ana.id);
    const place = { appId, scope: 'APP' as const, taskId: null, channelId: null, memoryId: null, userId: ana.id, shared: true };
    const base = { place, key: 'trip', chat: { channelId: chat.channelId, keptMemoryId: null }, writer: { agentId, workerId: null, userId: ana.id } };
    expect(await db.$transaction(tx => saveChatbotValueInTurn(tx, { ...base, store: 'single', item: null, value: 'Paris' }, () => 'locked'))).toEqual({ saved: true });
    expect(await db.$transaction(tx => saveChatbotValueInTurn(tx, { ...base, store: 'list', item: 'new', value: 'Rome' }, () => 'locked'))).toEqual({ refused: 'SHAPE_OR_SETTING_CONFLICT' });
    expect(await db.$transaction(tx => saveChatbotValueInTurn(tx, { ...base, store: 'log', item: null, value: 'x' }, () => 'locked'))).toEqual({ refused: 'SHAPE_OR_SETTING_CONFLICT' });
    expect((await rows()).map(r => [r.key, r.shape, r.userId])).toEqual([['trip', 'SINGLE', ana.id]]);
  });

  it('one shape per name: a field key starting with active_ is BAD_KEY, so no field shares a name with a list note', async () => {
    await declare([{ field: 'channel.items', store: 'list' }, { field: 'channel.active_items', store: 'list' }]);
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.items': { item: 'new', value: 'One' }, 'channel.active_items': { item: 'new', value: 'Two' } });
    expect(reasons(out.unsavedValues)).toEqual({ 'channel.active_items': 'BAD_KEY' });
    expect((await rows()).map(r => [r.key, r.shape])).toEqual([['active_items', 'SINGLE'], ['items', 'LIST_ITEM']]);
  });

  it('a field name with a NUL or a lone surrogate is recorded with U+FFFD, and the message still commits', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.a\u0000b': 1, 'channel.c\uD800d': 2, industry: 'rail' });
    expect(out.unsavedValues.map(u => u.field).sort()).toEqual(['channel.a\uFFFDb', 'channel.c\uFFFDd']);
    expect((await lastAssistantData(chat))?.unsavedValues).toEqual(out.unsavedValues);
    expect((await rows()).map(r => r.key)).toEqual(['industry']);
  });

  it('a long field name is cut by code point: an emoji at the cut stays whole, and the message still commits', async () => {
    const chat = await start(ana.id);
    const long = `channel.${'a'.repeat(118)}${'\u{1F600}'.repeat(20)}`;
    const out = await turn(ana.id, chat.chatId, { [long]: 1 });
    const [recorded] = out.unsavedValues.map(u => u.field);
    expect(recorded).toBe(`channel.${'a'.repeat(118)}\u{1F600}…`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(recorded)).toBe(false);
    expect((await lastAssistantData(chat))?.unsavedValues).toEqual(out.unsavedValues);
  });

  it('F5: the record lists at most 100 names and says how many more were left out', async () => {
    const chat = await start(ana.id);
    const data = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`channel.undeclared${i}`, i]));
    const out = await turn(ana.id, chat.chatId, data);
    expect(out.unsavedValues).toHaveLength(101);
    expect(out.unsavedValues.slice(0, 100).every(u => u.reason === 'NOT_DECLARED')).toBe(true);
    expect(out.unsavedValues[100]).toEqual({ field: '(50 more)', reason: 'OVER_LIMIT' });
  });

  it('F7: app.items and channel.items each keep the item being talked about', async () => {
    await declare([{ field: 'app.items', store: 'list' }, { field: 'channel.items', store: 'list' }]);
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'app.items': { item: 'new', value: 'App one' } });
    await turn(ana.id, chat.chatId, { 'channel.items': { item: 'new', value: 'Chat one' } });
    const out = await turn(ana.id, chat.chatId, { 'app.items': 'App one, again', 'channel.items': 'Chat one, again' });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).filter(r => r.shape === 'LIST_ITEM').map(r => [r.scope, r.itemKey, r.value])).toEqual([
      ['APP', 'app-one', 'App one, again'],
      ['CHANNEL', 'chat-one', 'Chat one, again'],
    ]);
  });

  // LOCAL P3 on #9482 (George): without the `active-` spelling, an App list `items` and a channel list `app_items` would
  // share one note (`active_app_items`).
  it('F7: an App list items and a channel list app_items keep separate notes', async () => {
    await declare([{ field: 'app.items', store: 'list' }, { field: 'channel.app_items', store: 'list' }]);
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'app.items': { item: 'new', value: 'App one' } });
    await turn(ana.id, chat.chatId, { 'channel.app_items': { item: 'new', value: 'Chat one' } });
    const out = await turn(ana.id, chat.chatId, { 'app.items': 'App one, again', 'channel.app_items': 'Chat one, again' });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).filter(r => r.shape === 'LIST_ITEM').map(r => [r.key, r.itemKey, r.value])).toEqual([
      ['app_items', 'chat-one', 'Chat one, again'],
      ['items', 'app-one', 'App one, again'],
    ]);
  });

  it('F7: one person\'s turn never moves another person\'s item being talked about', async () => {
    await declare([{ field: 'user.items', store: 'list', shared: true }]);
    const chat = await start(ana.id);
    await addMember(chat.channelId, ben.id);
    await turn(ana.id, chat.chatId, { 'user.items': { person: '@ana-6332', item: 'new', value: 'Ana trip' } });
    await turn(ben.id, chat.chatId, { 'user.items': { person: '@ben-6332', item: 'new', value: 'Ben trip' } });
    const out = await turn(ana.id, chat.chatId, { 'user.items': { person: '@ana-6332', value: 'Ana trip, later' } });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).filter(r => r.shape === 'LIST_ITEM').map(r => [r.userId, r.itemKey, r.value])).toEqual(
      [[ana.id, 'ana-trip', 'Ana trip, later'], [ben.id, 'ben-trip', 'Ben trip']],
    );
  });

  it('F3: two turns saving the same App names in opposite orders both save everything', async () => {
    await declare([{ field: 'app.a' }, { field: 'app.b' }, { field: 'app.c' }]);
    const one = await start(ana.id);
    const two = await start(ben.id);
    for (let round = 0; round < 5; round++) {
      const [x, y] = await Promise.all([
        turn(ana.id, one.chatId, { 'app.a': round, 'app.b': round, 'app.c': round }),
        turn(ben.id, two.chatId, { 'app.c': -round, 'app.b': -round, 'app.a': -round }),
      ]);
      expect([x.unsavedValues, y.unsavedValues]).toEqual([[], []]);
    }
  });
});
