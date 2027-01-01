/**
 * amalit-server#9820: a chat turn's wrapped `{ value: null }` answer is not saved and not reported: it is "nothing said", like a bare null.
 * Driven through the real `processChatResponse` on a real database (the harness of resolvers.chatbotValueTurnWrite6332.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { isAuthenticatedDataEnvelope } from '../../../../core/lib/nodeCrypto.js';
import { saidNothing } from '../../../lib/chatbotValues/fields.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { parseDataKey } from '../../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';

let org: { id: string; urn: string };
let ana: { id: string };
let ben: { id: string };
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
  const cy = await db.user.create({ data: { handle: 'cy-6332', roles: ['READER'] } });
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
    // A second stage that declares `user.age` as shared, where the first does not.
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
  select: { key: true, value: true, isEncrypted: true },
  orderBy: [{ key: 'asc' }, { itemKey: 'asc' }, { userId: 'asc' }],
});

async function addMember(channelId: string, userId: string) {
  await db.channelMember.create({ data: { channelId, userId } });
}


/** Every wrapped form of an answer that says nothing, for the declared fields of SCOPE_FIELDS: the value, person and item shapes. */
const WRAPPED_NULLS: Record<string, unknown> = {
  'channel.topic': { value: null },
  'user.age': { value: null, person: '@ana-6332' },
  'channel.items': { value: null, item: 'new' },
  'channel.notes': { value: null },
  'channel.user.mood': { value: null, person: '@ana-6332' },
};
const countRows = () => db.chatbotValue.count({ where: { appId } });

describe('#9820 a wrapped null is nothing said (the rule: a wrapped null is a null; no value to store is not a value of null)', () => {
  // Reproduced on main before the change (the issue's hypothesis was a throw; it is not): the turn returns normally and SAVES a row whose
  // value is the JSON `null`: a single value, a list item under a new key (which also becomes the active item), a log entry.
  it('plain memory: every wrapped form saves nothing and reports nothing', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, WRAPPED_NULLS);
    expect(out.unsavedValues).toEqual([]);
    expect(await rows()).toEqual([]); // no value row, no list item and its active_ marker, no log entry
  });

  it('each wrapped form alone (value, person, item) saves nothing and reports nothing', async () => {
    const chat = await start(ana.id);
    for (const [field, answer] of Object.entries(WRAPPED_NULLS)) {
      const out = await turn(ana.id, chat.chatId, { [field]: answer });
      expect(out.unsavedValues, field).toEqual([]);
      expect(await countRows(), field).toBe(0);
    }
  });

  it('an encrypted memory: nothing saved either (no sealed null row)', async () => {
    const key = parseDataKey(Buffer.alloc(32, 9).toString('base64'));
    const chat = await start(ana.id, 'private');
    await db.memory.update({ where: { id: chat.memoryId }, data: { isEncrypted: true } });
    sessionKeyCache.set('chat-9820', chat.memoryId, key, { memoryClass: 'private' });
    const out = await turn(ana.id, chat.chatId, { ...WRAPPED_NULLS, industry: 'SaaS' });
    expect(out.unsavedValues).toEqual([]);
    // The positive control: the same turn's real value is sealed and saved, so the key was honoured and the nulls are what made no row.
    const stored = await rows();
    expect(stored.map(r => [r.key, r.isEncrypted])).toEqual([['industry', true]]);
    expect(isAuthenticatedDataEnvelope(stored[0]!.value, key)).toBe(true);
  });

  it('with two people, a wrapped null that names nobody is nothing said, not PERSON_NOT_NAMED', async () => {
    const chat = await start(ana.id);
    await addMember(chat.channelId, ben.id);
    const out = await turn(ana.id, chat.chatId, { 'user.age': { value: null }, 'channel.user.mood': { value: null }, 'user.nickname': { value: null, person: '@nobody' } });
    expect(out.unsavedValues).toEqual([]);
    expect(await countRows()).toBe(0);
  });

  it('a null the model nests inside a value is a value: {value: {value: null}}, {value: [null]} and {value: {a: null}} are saved as said', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': { value: { value: null } }, industry: { value: [null] }, 'user.age': { value: { a: null } } });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).map(r => [r.key, r.value])).toEqual([['age', { a: null }], ['industry', [null]], ['topic', { value: null }]]);
  });

  it('a wrapped null on a name that cannot be saved is silent, like a bare null (the skip comes before the name checks)', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { nope: { value: null }, 'app.user': { value: null }, 'channel.User': { value: null }, 'user.diet.kind': null });
    expect(out.unsavedValues).toEqual([]);
    expect(await countRows()).toBe(0);
    // ... while the same names with a real value are still reported, so the silence is the null's.
    const loud = await turn(ana.id, chat.chatId, { nope: { value: 'x' } });
    expect(loud.unsavedValues.map(u => u.field)).toEqual(['nope']);
  });

  it('a bare null still skips, and a real value beside a wrapped null still saves', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': null, 'user.age': { value: null }, industry: 'SaaS' });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).map(r => [r.key, r.value])).toEqual([['industry', 'SaaS']]);
  });

  it('a value that is falsy but said is saved, wrapped or not: 0, false and the empty string are not nothing', async () => {
    const chat = await start(ana.id);
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': { value: '' }, 'user.age': { value: 0 }, industry: { value: false } });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).map(r => [r.key, r.value])).toEqual([['age', 0], ['industry', false], ['topic', '']]);
  });

  it('a wrapped null does not overwrite what is already saved, and an existing stored null reads as it did', async () => {
    const chat = await start(ana.id);
    await turn(ana.id, chat.chatId, { 'channel.topic': 'Lisbon' });
    const out = await turn(ana.id, chat.chatId, { 'channel.topic': { value: null } });
    expect(out.unsavedValues).toEqual([]);
    expect((await rows()).map(r => [r.key, r.value])).toEqual([['topic', 'Lisbon']]);
    // A row that already holds the JSON null (from before this change) is read as before: the fix changes what is written, not what is read.
    await db.$executeRaw`UPDATE chatbot_values SET value = 'null'::jsonb WHERE app_id = ${appId}`;
    expect((await rows()).map(r => [r.key, r.value])).toEqual([['topic', null]]);
  });
});

describe('#9820 saidNothing, the one decision', () => {
  it('null and undefined, bare or wrapped (with or without a person or item), are nothing; anything else said is not', () => {
    for (const nothing of [null, undefined, { value: null }, { value: undefined }, { value: null, person: '@a' }, { value: null, item: 'new' }, { value: null, person: '@a', item: 'new' }]) {
      expect(saidNothing(nothing), JSON.stringify(nothing)).toBe(true);
    }
    for (const said of [0, false, '', [], {}, { value: { value: null } }, { value: [null] }, { value: { a: null } }, { value: 0 }, { value: false }, { value: '' }, { value: [] }, { value: {} }, { value: 'x', person: '@a' }, { other: null }, { value: null, extra: 1 }]) {
      expect(saidNothing(said), JSON.stringify(said)).toBe(false);
    }
  });
});
