/**
 * amalit-server#6332 Slice A (A1): the access table of the chatbot's saved values, through the one door
 * (`readChatbotValues` -> `chatbotValueReadFilter`). Acceptance 2, 12 (at the function; its door is Slice C), 13 (the write
 * rule) and 18 (one row per principal and place), on a real database.
 *
 * Fixture: one organization, App A and App B. Ana and Ben are members of App A; Mia is an organization ADMIN (a manager,
 * no App member row); Cara is a member of App B only; Olga is nobody. App A's memories: its shared memory, a group memory
 * with Ana and Ben, a second group memory with Ana only, Ana's personal memory shared with Ben, Ana's private memory.
 * Each holds one chat, and each value below is labelled; every case states exactly the labels it reads.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb, createDbNode } from '../../../../shared/test/helpers.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import {
  chatbotValueAppKeyMayWrite,
  chatbotValueCallerMayWrite,
  chatbotValueTurnPlace,
  type ChatbotValueTurn,
} from './access.js';
import { readChatbotValues } from './store.js';

const ids: Record<string, string> = {};
let appA = '';
let appB = '';
const mem: Record<string, string> = {};
const ch: Record<string, string> = {};

const ctx = (userId: string | undefined, extra: Partial<Context> = {}): Context => ({ workerCredential: null, db, userId, roles: [], ...extra });

async function person(name: string) {
  const u = await db.user.create({ data: { id: generateId(), handle: `${name}-6332`, roles: ['READER'] } });
  ids[name] = u.id;
  return u.id;
}

async function chat(memoryId: string, label: string) {
  const loc = `chats:${label}`;
  const root = await createDbNode(db, { loc, memoryId, name: label, content: 'x' });
  const c = await db.channel.create({ data: { id: generateId(), memoryId, loc, name: label, kind: 'AGENT_CHAT', chatRootNodeId: root.id } });
  ch[label] = c.id;
  return c.id;
}

/** One value row, labelled by its key. */
async function value(key: string, place: Partial<Prisma.ChatbotValueUncheckedCreateInput> & { appId: string; scope: 'APP' | 'TASK' | 'CHANNEL' }) {
  await db.chatbotValue.create({
    data: {
      key,
      value: { v: key },
      writtenByKind: 'AGENT',
      shared: place.userId ? (place.shared ?? false) : null,
      ...place,
    },
  });
}

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'cv6332', urn: `cv6332-${Date.now()}.com` } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'cv-agent', urn: `${org.urn}:cv-agent` } });
  appA = (await db.app.create({ data: { organizationId: org.id, name: 'cv-a', urn: `${org.urn}:cv-a` } })).id;
  appB = (await db.app.create({ data: { organizationId: org.id, name: 'cv-b', urn: `${org.urn}:cv-b` } })).id;
  await db.appAgent.create({ data: { appId: appA, agentId: agent.id } });
  const [ana, ben, mia, cara] = [await person('ana'), await person('ben'), await person('mia'), await person('cara')];
  await person('olga');
  await db.appMember.create({ data: { appId: appA, userId: ana, role: 'member' } });
  await db.appMember.create({ data: { appId: appA, userId: ben, role: 'member' } });
  await db.appMember.create({ data: { appId: appB, userId: cara, role: 'member' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: mia, role: 'ADMIN' } });

  const memory = async (label: string, data: Partial<Prisma.MemoryUncheckedCreateInput>) => {
    mem[label] = (await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${label}`, name: label, class: 'knowledge', ...data },
    })).id;
  };
  await memory('shared', { class: 'app', appId: appA, sharedMemoryOfAgentId: agent.id });
  await memory('sharedB', { class: 'app', appId: appB, sharedMemoryOfAgentId: agent.id });
  await memory('group', { class: 'group', appId: appA, visibility: 'GROUP' });
  await memory('group2', { class: 'group', appId: appA, visibility: 'GROUP' });
  await memory('personal', { class: 'personal', appId: appA, userId: ana, userMemoryOfAgentId: agent.id, visibility: null });
  await memory('private', { class: 'private', appId: appA, userId: ana, userMemoryOfAgentId: agent.id, visibility: null });
  for (const u of [ana, ben]) await db.memoryMember.create({ data: { memoryId: mem.group, userId: u, role: 'reader' } });
  await db.memoryMember.create({ data: { memoryId: mem.group2, userId: ana, role: 'reader' } });
  // An org-owned personal memory's share admits only an organization member (liveSharesWithCaller), so Ben is a READER of it.
  await db.orgMember.create({ data: { organizationId: org.id, userId: ben, role: 'READER' } });
  await db.memoryShare.create({ data: { memoryId: mem.personal, granteeId: ben, grantorId: ana, role: 'reader' } });

  for (const label of ['shared', 'sharedB', 'group', 'group2', 'personal', 'private']) await chat(mem[label], label);

  // App A, the App's shared memory.
  await value('appPlan', { appId: appA, scope: 'APP' });
  await value('anaAge', { appId: appA, scope: 'APP', userId: ana });
  await value('anaCity', { appId: appA, scope: 'APP', userId: ana, shared: true });
  await value('benAge', { appId: appA, scope: 'APP', userId: ben });
  await value('sharedTopic', { appId: appA, scope: 'CHANNEL', channelId: ch.shared });
  await value('sharedAnaMood', { appId: appA, scope: 'CHANNEL', channelId: ch.shared, userId: ana });
  await value('taskGoal', { appId: appA, scope: 'TASK', taskId: 'task-1' });
  // Kept with the group memory.
  await value('groupNote', { appId: appA, scope: 'CHANNEL', channelId: ch.group, memoryId: mem.group });
  await value('groupAnaAge', { appId: appA, scope: 'APP', memoryId: mem.group, userId: ana });
  await value('groupAnaCity', { appId: appA, scope: 'APP', memoryId: mem.group, userId: ana, shared: true });
  // Kept with the second group memory (Ana only).
  await value('group2Secret', { appId: appA, scope: 'CHANNEL', channelId: ch.group2, memoryId: mem.group2 });
  // Kept with Ana's personal memory (shared with Ben).
  await value('personalAnaAge', { appId: appA, scope: 'APP', memoryId: mem.personal, userId: ana });
  await value('personalNote', { appId: appA, scope: 'CHANNEL', channelId: ch.personal, memoryId: mem.personal });
  // Kept with Ana's private memory.
  await value('privateAnaAge', { appId: appA, scope: 'APP', memoryId: mem.private, userId: ana });
  await value('privateNote', { appId: appA, scope: 'CHANNEL', channelId: ch.private, memoryId: mem.private });
  // App B.
  await value('bPlan', { appId: appB, scope: 'APP' });
});

const keys = async (reader: Parameters<typeof readChatbotValues>[1]) =>
  (await readChatbotValues(db, reader)).map((r) => r.key).sort();
const sorted = (...k: string[]) => [...k].sort();

describe('#6332 A1 access: a person, a manager, an outsider (acceptance 2, 18)', () => {
  it('Ana (in the App) reads the App\'s values, her own shared or not, the chats she may read, and nothing of App B', async () => {
    expect(await keys({ kind: 'caller', ctx: ctx(ids.ana), appId: appA })).toEqual(sorted(
      'appPlan', 'anaAge', 'anaCity', 'sharedTopic', 'sharedAnaMood', 'taskGoal',
      'groupNote', 'groupAnaAge', 'groupAnaCity', 'group2Secret',
      'personalAnaAge', 'personalNote', 'privateAnaAge', 'privateNote',
    ));
  });

  it('Ben (in the App) never reads Ana\'s unshared values, in the App, a group memory or her shared personal memory (QOK A)', async () => {
    expect(await keys({ kind: 'caller', ctx: ctx(ids.ben), appId: appA })).toEqual(sorted(
      'appPlan', 'anaCity', 'benAge', 'sharedTopic', 'taskGoal', 'groupNote', 'groupAnaCity', 'personalNote',
    ));
  });

  it('a member does not read the channel. values of a chat they may not read (Ben, group2)', async () => {
    const read = await keys({ kind: 'caller', ctx: ctx(ids.ben), appId: appA });
    expect(read).not.toContain('group2Secret');
    expect(read).not.toContain('privateNote');
  });

  it('a manager (organization ADMIN) reads what a person in the App reads, never an unshared value about anyone', async () => {
    expect(await keys({ kind: 'caller', ctx: ctx(ids.mia), appId: appA })).toEqual(sorted(
      'appPlan', 'anaCity', 'sharedTopic', 'taskGoal',
    ));
  });

  it('a person outside the App reads nothing (Olga; Cara of App B)', async () => {
    expect(await keys({ kind: 'caller', ctx: ctx(ids.olga), appId: appA })).toEqual([]);
    expect(await keys({ kind: 'caller', ctx: ctx(ids.cara), appId: appA })).toEqual([]);
    expect(await keys({ kind: 'caller', ctx: ctx(ids.cara), appId: appB })).toEqual(['bPlan']);
  });

  it('a caller with no person reads nothing', async () => {
    expect(await keys({ kind: 'caller', ctx: ctx(undefined), appId: appA })).toEqual([]);
  });

  it('a host worker reads only what its credential reaches: a credential that reaches no App reads nothing of it', async () => {
    const bound = ctx(ids.ana, { workerCredential: { id: generateId() } as never });
    expect(await keys({ kind: 'caller', ctx: bound, appId: appA })).not.toContain('appPlan');
    expect(await keys({ kind: 'caller', ctx: bound, appId: appA })).not.toContain('anaAge');
  });
});

describe('#6332 A1 access: the App with its key (acceptance 12, at the function; the door is Slice C)', () => {
  it('reads every value of its own App, unshared ones and a personal memory\'s included, never a private memory\'s', async () => {
    expect(await keys({ kind: 'appKey', appId: appA })).toEqual(sorted(
      'appPlan', 'anaAge', 'anaCity', 'benAge', 'sharedTopic', 'sharedAnaMood', 'taskGoal',
      'groupNote', 'groupAnaAge', 'groupAnaCity', 'group2Secret', 'personalAnaAge', 'personalNote',
    ));
  });

  it('reads nothing of another App', async () => {
    expect(await keys({ kind: 'appKey', appId: appB })).toEqual(['bPlan']);
  });

  it('may write a value of its own App, a personal memory\'s included; is refused another App\'s and a private memory\'s', () => {
    expect(chatbotValueAppKeyMayWrite(appA, { appId: appA }, null)).toEqual({ ok: true });
    expect(chatbotValueAppKeyMayWrite(appA, { appId: appA }, 'personal')).toEqual({ ok: true });
    expect(chatbotValueAppKeyMayWrite(appA, { appId: appB }, null)).toEqual({ refused: 'OTHER_APP' });
    expect(chatbotValueAppKeyMayWrite(appA, { appId: appA }, 'private')).toEqual({ refused: 'PRIVATE_MEMORY' });
  });
});

describe('#6332 A1 access: an Agent in its turn', () => {
  const turn = (label: string, over: Partial<ChatbotValueTurn> = {}): ChatbotValueTurn => ({
    appId: appA,
    channelId: ch[label],
    keptMemoryId: label === 'shared' ? null : mem[label],
    taskId: null,
    personId: ids.ana,
    personAlone: true,
    ...over,
  });

  it('in the App\'s shared memory, Ana alone: the App\'s values, this chat\'s, and Ana\'s own, shared or not', async () => {
    expect(await keys({ kind: 'turn', turn: turn('shared') })).toEqual(sorted('appPlan', 'anaAge', 'anaCity', 'sharedTopic', 'sharedAnaMood'));
  });

  it('with a second person in the chat, Ana\'s unshared values are not given (acceptance 3, read side)', async () => {
    expect(await keys({ kind: 'turn', turn: turn('shared', { personAlone: false }) })).toEqual(sorted('appPlan', 'anaCity', 'sharedTopic'));
  });

  it('a task\'s values only for a chat with that task (none until #6854)', async () => {
    expect(await keys({ kind: 'turn', turn: turn('shared', { taskId: 'task-1' }) })).toContain('taskGoal');
    expect(await keys({ kind: 'turn', turn: turn('shared') })).not.toContain('taskGoal');
  });

  it('in a group memory: the memory\'s values, never the same name from the App\'s shared memory (item 3)', async () => {
    expect(await keys({ kind: 'turn', turn: turn('group') })).toEqual(sorted('appPlan', 'groupNote', 'groupAnaAge', 'groupAnaCity'));
  });

  it('a turn with no person reads no value about a person', async () => {
    expect(await keys({ kind: 'turn', turn: turn('shared', { personId: null, personAlone: false }) })).toEqual(sorted('appPlan', 'sharedTopic'));
  });

  it('never reads another App\'s values, whatever chat it names', async () => {
    expect(await keys({ kind: 'turn', turn: turn('sharedB', { appId: appA, keptMemoryId: null }) })).toEqual(['appPlan', 'anaAge', 'anaCity'].sort());
    expect(await keys({ kind: 'turn', turn: { ...turn('sharedB'), appId: appB, keptMemoryId: null } })).toEqual(['bPlan']);
  });
});

describe('#6332 A1 the write rule (item 3, 5, 6; acceptance 13)', () => {
  const t = (over: Partial<ChatbotValueTurn> = {}): ChatbotValueTurn => ({
    appId: 'app', channelId: 'chan', keptMemoryId: null, taskId: null, personId: 'ana', personAlone: true, ...over,
  });
  const members = new Set(['ana', 'ben']);

  it('nobody writes by hand: a person, a manager and a host worker are refused', () => {
    expect(chatbotValueCallerMayWrite()).toEqual({ refused: 'NO_HAND_WRITE' });
  });

  it('places a value in the chat\'s own App, chat and memory, never one the model names', () => {
    expect(chatbotValueTurnPlace(t(), { scope: 'CHANNEL', aboutUserId: null, shared: false }, members)).toEqual({
      place: { appId: 'app', scope: 'CHANNEL', taskId: null, channelId: 'chan', memoryId: null, userId: null, shared: null },
    });
    expect(chatbotValueTurnPlace(t({ keptMemoryId: 'm' }), { scope: 'APP', aboutUserId: 'ana', shared: false }, members)).toEqual({
      place: { appId: 'app', scope: 'APP', taskId: null, channelId: null, memoryId: 'm', userId: 'ana', shared: false },
    });
  });

  it('refuses what cannot be saved, with its reason', () => {
    expect(chatbotValueTurnPlace(t(), { scope: 'TASK', aboutUserId: null, shared: false }, members)).toEqual({ refused: 'NO_TASK' });
    expect(chatbotValueTurnPlace(t({ keptMemoryId: 'm', taskId: 'x' }), { scope: 'TASK', aboutUserId: null, shared: false }, members)).toEqual({ refused: 'TASK_OUTSIDE_SHARED_MEMORY' });
    expect(chatbotValueTurnPlace(t({ keptMemoryId: 'm' }), { scope: 'APP', aboutUserId: null, shared: false }, members)).toEqual({ refused: 'APP_OUTSIDE_SHARED_MEMORY' });
    expect(chatbotValueTurnPlace(t(), { scope: 'APP', aboutUserId: 'olga', shared: true }, members)).toEqual({ refused: 'NOT_IN_CHAT' });
    expect(chatbotValueTurnPlace(t(), { scope: 'APP', aboutUserId: 'ben', shared: false }, members)).toEqual({ refused: 'NOT_OWN_WORDS' });
    expect(chatbotValueTurnPlace(t({ personId: null }), { scope: 'CHANNEL', aboutUserId: 'ana', shared: true }, members)).toEqual({ refused: 'NO_PERSON' });
  });

  it('a shared value may be about any person member, whoever said it', () => {
    expect('place' in chatbotValueTurnPlace(t(), { scope: 'APP', aboutUserId: 'ben', shared: true }, members)).toBe(true);
  });
});
