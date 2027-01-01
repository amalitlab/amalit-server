/**
 * #7051 (QPX answered B, Holger 2026-12-16: "Yes, but only in chats kept in the App's shared memory"): the key of an
 * ORGANIZATION App, with no person signed in, takes turns (`sendChatMessage`, `processChatResponse`) in a chat kept in its
 * own App's shared memory that was started for a person it may act for. Nothing else opens: every other chat answers
 * CHAT_NOT_FOUND, a host key or a session-bound key keeps FORBIDDEN for every chatId, and the key gets no other write.
 *
 * Pins, red on main 65685c30ee (the turns answer FORBIDDEN for the key):
 *   - both turns succeed for a shared chat, and the messages carry `data.sentByApp = { appId, forUserId }` (no key id,
 *     no `createdBy`, no `authorUserId`); a message a signed-in person sends carries no mark;
 *   - a personal, private or group chat, another App's shared chat, a worker's memory, a session's memory and an unknown
 *     chatId all answer the same CHAT_NOT_FOUND, on both mutations;
 *   - a key that holds or once held `host:operate` and a session-bound key get FORBIDDEN for every chatId and write nothing;
 *   - a non-null `aiConfigChoice` is BAD_USER_INPUT and writes nothing;
 *   - a turn saves a memory-wide extracted field and no value about the person;
 *   - the key still cannot create a node in the shared memory, nor rename, summarize, delete or read a chat;
 *   - a person removed from the App is refused on the next turn; a personal App's key is as before.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { workerSlugBase } from '../../../lib/workerSlug.js';
import { appKeyChatLocFilter } from '../../../lib/chatLoc.js';
import { admitAppKeyChatTurn } from './appKeyChatTurn.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';


const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let org: { id: string; urn: string };
let ann: string, adminId: string;
let agent: { id: string; systemMemoryId: string };
let app: { id: string; urn: string };
let keyId: string;
let rawKey: string;
let key: Context;
let sharedChat: string;
let sharedHome: string;

const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] } as Context);
const keyOf = (appId: string, appKeyId: string, extra: Partial<Context> = {}): Context => ({ db, appId, appKeyId, roles: [], ...extra } as Context);

const refusal = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: any) => e);
  expect(err, 'expected a refusal').not.toBeNull();
  return { code: err.extensions?.code ?? err.code, message: err.message as string };
};
const send = (c: Context, chatId: string, extra: Record<string, unknown> = {}) =>
  M.sendChatMessage({}, { chatId, userMessage: 'hi', ...extra }, c);
const respond = (c: Context, chatId: string, toolResponse: Record<string, unknown> = { message: 'ok', onTrack: true }) =>
  M.processChatResponse({}, { chatId, toolResponse }, c);
/** Every row a turn could touch, compared whole: a count alone passes an update to an existing row (#7051 blind review). */
const writes = async (...alsoMemoryIds: string[]) => ({
  nodes: await db.node.count(),
  revisions: await db.nodeRevision.count(),
  rows: JSON.stringify(await db.node.findMany({ where: { memoryId: sharedHome }, orderBy: { id: 'asc' } })),
  // Other memories a case plants rows in (#7765): a count passes an in-place update there too.
  otherRows: JSON.stringify(await db.node.findMany({ where: { memoryId: { in: alsoMemoryIds } }, orderBy: { id: 'asc' } })),
});
const messagesOf = (chatId: string) =>
  db.node.findMany({ where: { loc: { startsWith: `${chatId}:messages:` }, memoryId: sharedHome }, orderBy: { seq: 'asc' } }); // loc-scope-ok: scoped to the shared home just above

const seedFlow = async (memoryId: string) => {
  for (const row of [
    // `region` is declared memory-wide; `industry` is about the person.
    { loc: 'config', data: { agentExtractionSpec: [{ field: 'memory.region' }] } },
    { loc: 'conversations', data: {} },
    // #6332 A2: a turn saves by the field's words; `user.industry` is about the person, `channel.region` is the chat's.
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false, extractionSpec: [{ field: 'user.industry' }, { field: 'channel.region' }] } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts', data: {} },
    { loc: 'prompts:step', content: 'KEY TURN STAGE', data: {} },
  ]) {
    await db.node.upsert({
      where: { loc_memoryId: { loc: row.loc, memoryId } },
      update: { data: row.data as never, content: row.content ?? undefined },
      create: { id: generateId(), memoryId, loc: row.loc, name: row.loc.split(':').pop()!, nodeType: 'system', data: row.data as never, content: row.content ?? null },
    });
  }
};

/** A chat root a bare filter can find: the refusals are decided before anything of the chat is read. */
const plantChat = async (memoryId: string, tag: string) => {
  const loc = `chats:20261217000000-${tag}-flow`;
  await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'chat', data: { scope: 'shared', userId: ann, conversationName: 'flow', stageName: 'step' } as never } });
  return loc;
};

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-7051', urn: 'org-7051' } });
  adminId = (await db.user.create({ data: { githubId: 70510, githubUsername: 'admin-7051', roles: ['ADMIN'] } })).id;
  ann = (await db.user.create({ data: { githubId: 70511, githubUsername: 'ann-7051', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: adminId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: ann, role: 'CONTRIBUTOR' } });
  const created = await M.createAgent({}, { orgRef: org.id, name: 'turns-agent', visibility: 'ORGANIZATION' }, { db, roles: ['ADMIN'], userId: adminId });
  agent = created;
  await seedFlow(created.systemMemoryId);
  const made = await createDbAppWithKey(db, 'team7051', org.id);
  app = made.app; keyId = made.appKey.id; rawKey = made.rawKey;
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: ann, role: 'member' } });
  await serveEveryAgent(db);
  key = keyOf(app.id, keyId);
  sharedChat = (await M.startChat({}, { agentRef: agent.id, userId: ann, scope: 'shared', conversationName: 'flow' }, key)).chatId;
  sharedHome = (await db.memory.findFirstOrThrow({ where: { appId: app.id, class: 'app', userMemoryOfAgentId: null } })).id;
});

describe('#7051 the key takes turns in a shared chat of its own App, started for a person it may act for', () => {
  it('sendChatMessage and processChatResponse succeed, and each message is marked as the App\'s act for the person', async () => {
    const sent = await send(key, sharedChat);
    expect(sent.systemMessage).toContain('KEY TURN STAGE');
    await respond(key, sharedChat);
    const rows = await messagesOf(sharedChat);
    expect(rows.map((r) => (r.data as any).role)).toEqual(['user', 'assistant']);
    for (const row of rows) {
      expect((row.data as any).sentByApp).toEqual({ appId: app.id, forUserId: ann });
      // No key id in what the App's participants can read, and the person is not made the author.
      expect(JSON.stringify(row.data)).not.toContain(keyId);
      expect(row.createdBy).toBeNull();
      expect((row.data as any).authorUserId).toBeUndefined();
    }
  });

  it('a chat the person started with her own token is admitted too, and her own messages carry no mark', async () => {
    const hers = (await M.startChat({}, { agentRef: agent.id, scope: 'shared', appRef: app.id, conversationName: 'flow' }, asUser(ann))).chatId;
    await send(asUser(ann), hers);
    await send(key, hers);
    await respond(key, hers);
    const rows = await messagesOf(hers);
    const marks = rows.map((r) => (r.data as any).sentByApp ?? null);
    expect(marks[0]).toBeNull();
    expect(marks.slice(1)).toEqual([{ appId: app.id, forUserId: ann }, { appId: app.id, forUserId: ann }]);
    expect(rows[0].createdBy).toBe(ann);
  });

  it('chatHistory shows the mark and stays out of the key\'s reach', async () => {
    await send(key, sharedChat);
    const history = await Q.chatHistory({}, { chatId: sharedChat }, asUser(ann));
    expect(history[0].sentByApp).toEqual({ appId: app.id, forUserId: ann });
    expect((await refusal(Q.chatHistory({}, { chatId: sharedChat }, key))).code).toBe('UNAUTHENTICATED'); // the key is not admitted to a transcript read
  });
});

describe('#7051 every other chat, and a chat that does not exist, is CHAT_NOT_FOUND', () => {
  it('a personal, private and group chat, another App\'s shared chat, a worker\'s memory, a session\'s memory and an unknown id', async () => {
    const mk = (data: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), name: `m-${generateId().slice(-6)}`, urn: `org-7051:m-${generateId().slice(-8)}`, organizationId: org.id, ...data } as never });
    const personal = await mk({ class: 'personal', userId: ann, appId: app.id, userMemoryOfAgentId: agent.id, createdBy: ann });
    const priv = await mk({ class: 'private', userId: ann, appId: app.id, userMemoryOfAgentId: agent.id, createdBy: ann });
    const group = await mk({ class: 'group', createdBy: ann });
    const other = await createDbAppWithKey(db, 'other7051', org.id);
    const otherShared = await mk({ class: 'app', appId: other.app.id });
    const workerHome = await mk({ class: 'app', appId: app.id });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Iris', slug: workerSlugBase('Iris'), memoryId: workerHome.id } });
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    const chats = {
      personal: await plantChat(personal.id, 'a'),
      private: await plantChat(priv.id, 'b'),
      group: await plantChat(group.id, 'c'),
      otherApp: await plantChat(otherShared.id, 'd'),
      worker: await plantChat(workerHome.id, 'e'),
      session: await plantChat(session.memoryId, 'f'),
      unknown: 'chats:20261217000000-nope-flow',
    };
    // The planted memories' own rows are compared too (#8215): a count passes an in-place update of one of them that makes no revision.
    const planted = [personal.id, priv.id, group.id, otherShared.id, workerHome.id, session.memoryId];
    const before = await writes(...planted);
    // One row in each planted memory (#8852): a count alone passes two rows in one memory and none in another.
    expect((JSON.parse(before.otherRows) as { memoryId: string }[]).map((r) => r.memoryId).sort()).toEqual([...planted].sort());
    const answers = new Set<string>();
    for (const [name, chatId] of Object.entries(chats)) {
      for (const call of [() => send(key, chatId), () => respond(key, chatId)]) {
        const r = await refusal(call());
        expect({ name, code: r.code }).toEqual({ name, code: 'CHAT_NOT_FOUND' });
        answers.add(JSON.stringify(r));
      }
    }
    expect(answers.size).toBe(1);
    expect(await writes(...planted)).toEqual(before);
  });
});

describe('#7051 who the key is', () => {
  it('a key that holds, or once held, host:operate is FORBIDDEN for a shared chat and for an unknown id, and writes nothing', async () => {
    const scope = await db.appKeyScope.create({ data: { id: generateId(), appKeyId: keyId, scope: 'host:operate', grantedByUserId: adminId, hostId: 'orca1' } });
    for (const phase of ['live', 'revoked']) {
      if (phase === 'revoked') await db.appKeyScope.update({ where: { id: scope.id }, data: { revokedAt: new Date(), revokedByUserId: adminId } });
      const before = await writes();
      for (const chatId of [sharedChat, 'chats:20261217000000-nope-flow']) {
        for (const call of [() => send(key, chatId), () => respond(key, chatId)]) {
          expect({ phase, code: (await refusal(call())).code }).toEqual({ phase, code: 'FORBIDDEN' });
        }
      }
      expect(await writes()).toEqual(before);
    }
  });

  it('a session-bound key is FORBIDDEN for a shared chat and for an unknown id', async () => {
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    const bound = keyOf(app.id, keyId, { sessionId: session.id });
    const before = await writes();
    for (const chatId of [sharedChat, 'chats:20261217000000-nope-flow']) {
      for (const call of [() => send(bound, chatId), () => respond(bound, chatId)]) {
        expect((await refusal(call())).code).toBe('FORBIDDEN');
      }
    }
    expect(await writes()).toEqual(before);
  });

  it('a personal App\'s key is as before: it takes no turn as a key', async () => {
    const owner = await db.user.create({ data: { githubId: 70512, githubUsername: 'owner-7051', roles: ['READER'] } });
    const rawKey = `hdr_app_${generateId()}`;
    const solo = await db.app.create({ data: { id: generateId(), name: 'solo', urn: `${owner.id}:solo`, ownerUserId: owner.id } as never });
    const soloKey = await db.appKey.create({ data: { id: generateId(), appId: solo.id, keyHash: `h-${rawKey}`, keyPreview: 'x' } as never });
    const r = await refusal(send(keyOf(solo.id, soloKey.id), sharedChat));
    expect(r.code).toBe('FORBIDDEN');
  });

  it('a person removed from the App is refused on the next turn, and nothing is written', async () => {
    await send(key, sharedChat);
    await db.appMember.delete({ where: { appId_userId: { appId: app.id, userId: ann } } });
    const before = await writes();
    for (const call of [() => send(key, sharedChat), () => respond(key, sharedChat)]) {
      expect((await refusal(call())).code).toBe('CHAT_NOT_FOUND');
    }
    expect(await writes()).toEqual(before);
  });
});

describe('#7051 what a turn may carry and write', () => {
  it('a non-null aiConfigChoice from the key is BAD_USER_INPUT and writes nothing', async () => {
    const before = await writes();
    const r = await refusal(send(key, sharedChat, { aiConfigChoice: 'anything' }));
    expect(r.code).toBe('BAD_USER_INPUT');
    expect(await writes()).toEqual(before);
  });

  // #6332 A5 (QAOH, Holger 2026-12-29: the person's own words): replaces A2's "saves nothing about the person".
  it('#6332 A5: a key turn saves the chat\'s value and the person\'s own, unshared, for the person it was admitted for, and writes no node', async () => {
    const answered = await respond(key, sharedChat, { message: 'ok', data: { 'user.industry': 'farming', 'channel.region': 'north' }, onTrack: true }) as { unsavedValues: unknown };
    expect(answered.unsavedValues).toEqual([]);
    const saved = await db.chatbotValue.findMany({ select: { key: true, userId: true, shared: true, value: true, writtenByKind: true }, orderBy: { key: 'asc' } });
    expect(saved).toEqual([
      { key: 'industry', userId: ann, shared: false, value: 'farming', writtenByKind: 'AGENT' },
      { key: 'region', userId: null, shared: null, value: 'north', writtenByKind: 'AGENT' },
    ]);
    expect(await db.node.count({ where: { memoryId: sharedHome, loc: 'data' } })).toBe(0);
  });

  it('the key still cannot create a node in the shared memory, nor rename, summarize or delete the chat', async () => {
    const home = sharedHome;
    const before = await writes();
    const codes = {
      createNode: (await refusal(M.createNode({}, { input: { memoryRef: home, loc: 'note', name: 'Note', content: 'x' } }, key))).code,
      updateChatTitle: (await refusal(M.updateChatTitle({}, { chatId: sharedChat, title: 'renamed' }, key))).code,
      saveChatSummary: (await refusal(M.saveChatSummary({}, { chatId: sharedChat, summary: 'sum' }, key))).code,
      deleteChat: (await refusal(M.deleteChat({}, { chatId: sharedChat }, key))).code,
    };
    // Not just "some throw": each is the door's own refusal, never a TypeError from a mis-shaped call.
    expect(codes).toEqual({ createNode: 'FORBIDDEN', updateChatTitle: 'UNAUTHENTICATED', saveChatSummary: 'FORBIDDEN', deleteChat: 'UNAUTHENTICATED' });
    expect(await writes()).toEqual(before);
    expect((await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome } })).deletedAt).toBeNull();
  });
});

describe('#6332 A5 a key turn saves the person\'s own words for the person it was admitted for, and nobody else (QAOH)', () => {
  let bob: { id: string; handle: string };
  let annHandle = '';
  let chatLoc = '';
  beforeEach(async () => {
    bob = await db.user.create({ data: { githubId: 70519, githubUsername: 'bob-7051-a5', roles: ['READER'] }, select: { id: true, handle: true } });
    await db.appMember.create({ data: { appId: app.id, userId: bob.id, role: 'member' } });
    annHandle = (await db.user.findUniqueOrThrow({ where: { id: ann }, select: { handle: true } })).handle;
    // `sharedChat` is the chat's loc in the shared home (the chat id the doors take), not a node id.
    chatLoc = sharedChat;
  });
  const channelOfShared = async () => {
    const root = await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome }, select: { id: true } });
    return (await db.channel.findFirstOrThrow({ where: { chatRootNodeId: root.id } })).id;
  };
  /** A stored message of the chat, as a turn would have written it (`createdBy` null: the platform wrote it). */
  const storedMessage = (n: number, createdBy: string | null, data: Record<string, unknown>) =>
    db.node.create({ data: { id: generateId(), memoryId: sharedHome, loc: `${chatLoc}:messages:${String(n).padStart(3, '0')}-user`, name: `m${n}`, nodeType: 'chat-message', content: 'hi', createdBy, data: data as never } });
  const values = () => db.chatbotValue.findMany({ where: { key: 'industry' }, select: { userId: true, value: true, shared: true } });

  it('a value about another person in the chat saves nothing unshared (NOT_OWN_WORDS); her own, named, is saved for her', async () => {
    await db.channelMember.create({ data: { channelId: await channelOfShared(), userId: bob.id } });
    const bobs = await respond(key, sharedChat, { message: 'ok', data: { 'user.industry': { person: `@${bob.handle}`, value: 'fishing' } }, onTrack: true }) as { unsavedValues: unknown };
    expect(bobs.unsavedValues).toEqual([{ field: 'user.industry', reason: 'NOT_OWN_WORDS' }]);
    expect(await values()).toEqual([]);
    const hers = await respond(key, sharedChat, { message: 'ok', data: { 'user.industry': { person: `@${annHandle}`, value: 'farming' } }, onTrack: true }) as { unsavedValues: unknown };
    expect(hers.unsavedValues).toEqual([]);
    expect(await values()).toEqual([{ userId: ann, value: 'farming', shared: false }]);
  });

  it('a stored message whose mark names another person adds that person and never changes whom the turn saves for', async () => {
    await db.channelMember.create({ data: { channelId: await channelOfShared(), userId: bob.id } });
    // A message no person wrote, marked as sent for Bob: Bob counts as in the chat, so an unnamed value must name whom.
    await storedMessage(1, null, { role: 'user', sentByApp: { appId: app.id, forUserId: bob.id } });
    const unnamed = await respond(key, sharedChat, { message: 'ok', data: { 'user.industry': 'farming' }, onTrack: true }) as { unsavedValues: unknown };
    expect(unnamed.unsavedValues).toEqual([{ field: 'user.industry', reason: 'PERSON_NOT_NAMED' }]);
    // The turn was admitted for Ann: her named value is hers; the stored mark does not make it Bob's.
    await respond(key, sharedChat, { message: 'ok', data: { 'user.industry': { person: `@${annHandle}`, value: 'farming' } }, onTrack: true });
    expect(await values()).toEqual([{ userId: ann, value: 'farming', shared: false }]);
  });

  it('a mark forged on a message a person wrote never lowers the count: the writer still counts', async () => {
    // Bob wrote it, and marked it as sent for Ann. The mark is read only from a message no person wrote, so Bob counts.
    await storedMessage(1, bob.id, { role: 'user', sentByApp: { appId: app.id, forUserId: ann } });
    const unnamed = await respond(key, sharedChat, { message: 'ok', data: { 'user.industry': 'farming' }, onTrack: true }) as { unsavedValues: unknown };
    expect(unnamed.unsavedValues).toEqual([{ field: 'user.industry', reason: 'PERSON_NOT_NAMED' }]);
    expect(await values()).toEqual([]);
  });
});

describe('#7051 each layer of the admission holds on its own', () => {
  const mkMemory = (data: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), name: `m-${generateId().slice(-6)}`, urn: `org-7051:m-${generateId().slice(-8)}`, organizationId: org.id, ...data } as never });

  it('a revoked key is FORBIDDEN even when the request reached the resolver', async () => {
    await db.appKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    for (const call of [() => send(key, sharedChat), () => respond(key, sharedChat)]) expect((await refusal(call())).code).toBe('FORBIDDEN');
  });

  it('the row filter alone matches the shared chat and no worker, session or other-tenant chat', async () => {
    const worker = await mkMemory({ class: 'app', appId: app.id });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Iris', slug: workerSlugBase('Iris'), memoryId: worker.id } });
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    const planted = {
      worker: await plantChat(worker.id, 'w'), session: await plantChat(session.memoryId, 's'),
    };
    const tenant = { id: app.id, organizationId: org.id };
    for (const [name, chatId] of Object.entries(planted)) {
      expect({ name, rows: await db.node.count({ where: appKeyChatLocFilter(chatId, tenant) }) }).toEqual({ name, rows: 0 });
    }
    expect(await db.node.count({ where: appKeyChatLocFilter(sharedChat, tenant) })).toBe(1);
    expect(await db.node.count({ where: appKeyChatLocFilter(sharedChat, { id: app.id, organizationId: generateId() }) })).toBe(0);
  });

  it('the admission alone refuses a chat that is not in the App\'s team space, whatever found it', async () => {
    const worker = await mkMemory({ class: 'app', appId: app.id });
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Mave', slug: workerSlugBase('Mave'), memoryId: worker.id } });
    const session = await M.startAgentSession(null, { agentRef: agent.id }, key);
    for (const [name, memoryId] of [['worker', worker.id], ['session', session.memoryId]] as const) {
      const chat = await db.node.findFirstOrThrow({ where: { loc: await plantChat(memoryId, `x${name}`), memoryId } });
      expect({ name, code: (await refusal(admitAppKeyChatTurn(key, chat))).code }).toEqual({ name, code: 'CHAT_NOT_FOUND' });
    }
    const hers = await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome } });
    await expect(admitAppKeyChatTurn(key, hers)).resolves.toEqual({ appId: app.id, forUserId: ann });
  });
});


describe('#7051 pins the blind review asked for', () => {
  const mkMemory = (data: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), name: `m-${generateId().slice(-6)}`, urn: `org-7051:m-${generateId().slice(-8)}`, organizationId: org.id, ...data } as never });

  it('a chat under a Channel\'s address in the shared memory is CHAT_NOT_FOUND on both turns (the key\'s memory clause keeps the Channel exclusion)', async () => {
    const loc = await plantChat(sharedHome, 'chan');
    expect(await db.node.count({ where: appKeyChatLocFilter(loc, { id: app.id, organizationId: org.id }) })).toBe(1); // control: found before the Channel exists
    // The Channel sits on an ANCESTOR of the chat: `channel: null` on the chat row does not see it, only the memory clause does.
    const channelRoot = await db.node.findFirstOrThrow({ where: { memoryId: sharedHome, loc: 'chats' } });
    await db.channel.create({ data: { id: generateId(), memoryId: sharedHome, loc: 'chats', name: 'ch', chatRootNodeId: channelRoot.id } });
    expect(await db.node.count({ where: appKeyChatLocFilter(loc, { id: app.id, organizationId: org.id }) })).toBe(0);
    for (const call of [() => send(key, loc), () => respond(key, loc)]) expect((await refusal(call())).code).toBe('CHAT_NOT_FOUND');
  });

  it('a chat with no recorded person, an encrypted shared memory and a soft-deleted chat are CHAT_NOT_FOUND', async () => {
    const noPerson = await plantChat(sharedHome, 'np');
    await db.node.updateMany({ where: { loc: noPerson, memoryId: sharedHome }, data: { data: { scope: 'shared', conversationName: 'flow', stageName: 'step' } as never } });
    const gone = await plantChat(sharedHome, 'del');
    await db.node.updateMany({ where: { loc: gone, memoryId: sharedHome }, data: { deletedAt: new Date() } });
    for (const [name, chatId] of [['noPerson', noPerson], ['deleted', gone]] as const) {
      for (const call of [() => send(key, chatId), () => respond(key, chatId)]) expect({ name, code: (await refusal(call())).code }).toEqual({ name, code: 'CHAT_NOT_FOUND' });
    }
    const hers = await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome } });
    await db.memory.update({ where: { id: sharedHome }, data: { isEncrypted: true } });
    expect((await refusal(admitAppKeyChatTurn(key, hers))).code).toBe('CHAT_NOT_FOUND');
    await db.memory.update({ where: { id: sharedHome }, data: { isEncrypted: false, deletedAt: new Date() } });
    expect((await refusal(admitAppKeyChatTurn(key, hers))).code).toBe('CHAT_NOT_FOUND');
  });

  it('a person the App created (no AppMember row) is admitted; one it did not create and who is no member is not', async () => {
    const minted = await db.user.create({ data: { githubId: 70513, githubUsername: 'minted-7051', roles: ['READER'], externalAppId: app.id } as never });
    const stranger = await db.user.create({ data: { githubId: 70514, githubUsername: 'stranger-7051', roles: ['READER'] } });
    const forMinted = await plantChat(sharedHome, 'mint');
    await db.node.updateMany({ where: { loc: forMinted, memoryId: sharedHome }, data: { data: { scope: 'shared', userId: minted.id, conversationName: 'flow', stageName: 'step' } as never } });
    const forStranger = await plantChat(sharedHome, 'str');
    await db.node.updateMany({ where: { loc: forStranger, memoryId: sharedHome }, data: { data: { scope: 'shared', userId: stranger.id, conversationName: 'flow', stageName: 'step' } as never } });
    const m = await db.node.findFirstOrThrow({ where: { loc: forMinted, memoryId: sharedHome } });
    await expect(admitAppKeyChatTurn(key, m)).resolves.toEqual({ appId: app.id, forUserId: minted.id });
    const st = await db.node.findFirstOrThrow({ where: { loc: forStranger, memoryId: sharedHome } });
    expect((await refusal(admitAppKeyChatTurn(key, st))).code).toBe('CHAT_NOT_FOUND');
  });

  it('the key\'s turn neither reads nor overwrites a value filed for the person, which her own turn does read', async () => {
    await db.node.update({ where: { loc_memoryId: { loc: 'prompts:step', memoryId: agent.systemMemoryId } }, data: { content: 'KEY TURN STAGE industry={{industry}};' } });
    await db.node.create({ data: { id: generateId(), memoryId: sharedHome, loc: 'data', name: 'data', nodeType: 'data', data: { users: { [ann]: { industry: 'PRIVATE-FARMING-7051' } } } as never } });
    const hers = (await M.startChat({}, { agentRef: agent.id, scope: 'shared', appRef: app.id, conversationName: 'flow' }, asUser(ann))).chatId;
    // Positive control: the template does reference the value, and the person's own turn is served it.
    expect((await send(asUser(ann), hers)).systemMessage).toContain('industry=PRIVATE-FARMING-7051;');
    const sent = await send(key, hers);
    expect(sent.systemMessage).toContain('KEY TURN STAGE industry=;');
    expect(JSON.stringify(sent)).not.toContain('PRIVATE-FARMING-7051');
    const answered = await respond(key, hers, { message: 'ok', data: { 'user.industry': 'x', 'channel.region': 'north' }, onTrack: true }) as { unsavedValues: unknown };
    // #6332 A5 (QAOH): both values are saved to the store, the person's for her; the old data node is as it was.
    expect(answered.unsavedValues).toEqual([]);
    expect(await db.chatbotValue.findMany({ select: { key: true, userId: true }, orderBy: { key: 'asc' } })).toEqual([{ key: 'industry', userId: ann }, { key: 'region', userId: null }]);
    const after = (await db.node.findFirstOrThrow({ where: { memoryId: sharedHome, loc: 'data' } })).data as any;
    expect(after).toEqual({ users: { [ann]: { industry: 'PRIVATE-FARMING-7051' } } });
  });

  it.each([['sendChatMessage', send], ['processChatResponse', respond]] as const)('%s: a chat whose person changes between the admission and the write is refused, and nothing is written', async (_name, turn) => {
    const bob = (await db.user.create({ data: { githubId: 70516, githubUsername: 'bob-7051', roles: ['READER'] } })).id;
    await db.appMember.create({ data: { appId: app.id, userId: bob, role: 'member' } });
    // Retarget the chat as the write transaction opens: after the admission has read the person, before the recheck.
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (...args: unknown[]) => {
            await target.node.updateMany({ where: { loc: sharedChat, memoryId: sharedHome }, data: { data: { scope: 'shared', userId: bob, conversationName: 'flow', stageName: 'step' } as never } });
            return (target.$transaction as any)(...args);
          };
        }
        const value = (target as any)[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect((await refusal(turn({ ...key, db: racing } as Context, sharedChat))).code).toBe('CHAT_AUTHORITY_SCOPE_CHANGED');
    expect(await messagesOf(sharedChat)).toEqual([]);
  });

  it('runChatTurn stays out of the key\'s reach', async () => {
    const before = await writes();
    const { code } = await refusal(M.runChatTurn({}, { chatId: sharedChat, userMessage: 'hi', clientKey: 'key-turn-7051' }, key));
    expect(code).toBe('CHAT_NOT_FOUND');
    expect(await writes()).toEqual(before);
  });
});

describe('#7426 pins the #7206 seats deferred', () => {
  const mkMemory = (data: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), name: `m-${generateId().slice(-6)}`, urn: `org-7051:m-${generateId().slice(-8)}`, organizationId: org.id, ...data } as never });

  it.each([
    ['a request session', { requestSession: { sessionId: 'request-session-7426', refused: false } }],
    ['a refused request session', { requestSession: { refused: true } }],
  ])('%s: the key is FORBIDDEN for a shared chat and for an unknown id, and writes nothing', async (_name, extra) => {
    const bound = keyOf(app.id, keyId, extra as Partial<Context>);
    const before = await writes();
    for (const chatId of [sharedChat, 'chats:20261217000000-nope-flow']) {
      for (const call of [() => send(bound, chatId), () => respond(bound, chatId)]) {
        expect((await refusal(call())).code).toBe('FORBIDDEN');
      }
    }
    expect(await writes()).toEqual(before);
  });

  it('the row filter alone refuses a chat of another App of the same organization and a user-owned app-class memory', async () => {
    const other = await createDbAppWithKey(db, 'sibling7426', org.id);
    const siblingShared = await mkMemory({ class: 'app', appId: other.app.id });
    // A user-owned memory has no organization (chk_memory_owner_xor).
    const userOwned = await mkMemory({ class: 'app', appId: app.id, organizationId: null, ownerUserId: ann, urn: `ann-7051:m-${generateId().slice(-8)}` });
    const tenant = { id: app.id, organizationId: org.id };
    const planted = { sibling: await plantChat(siblingShared.id, 'sib'), userOwned: await plantChat(userOwned.id, 'own') };
    for (const [name, chatId] of Object.entries(planted)) {
      expect({ name, rows: await db.node.count({ where: appKeyChatLocFilter(chatId, tenant) }) }).toEqual({ name, rows: 0 });
    }
    expect(await db.node.count({ where: appKeyChatLocFilter(sharedChat, tenant) })).toBe(1); // control
    // The same chats are unreachable through both turns.
    for (const chatId of Object.values(planted)) {
      for (const call of [() => send(key, chatId), () => respond(key, chatId)]) expect((await refusal(call())).code).toBe('CHAT_NOT_FOUND');
    }
  });

  it('a chat stamped with a scope other than shared is CHAT_NOT_FOUND', async () => {
    const stamped = await plantChat(sharedHome, 'priv');
    await db.node.updateMany({ where: { loc: stamped, memoryId: sharedHome }, data: { data: { scope: 'private', userId: ann, conversationName: 'flow', stageName: 'step' } as never } });
    const before = await writes();
    for (const call of [() => send(key, stamped), () => respond(key, stamped)]) expect((await refusal(call())).code).toBe('CHAT_NOT_FOUND');
    expect(await writes()).toEqual(before);
  });

  it('a value in the person\'s own personal memory is read by no turn, and the same value in the shared memory is read by hers', async () => {
    await db.node.update({ where: { loc_memoryId: { loc: 'prompts:step', memoryId: agent.systemMemoryId } }, data: { content: 'KEY TURN STAGE industry={{industry}};' } });
    const filed = { users: { [ann]: { industry: 'PERSONAL-MEMORY-7426' } } };
    const put = (memoryId: string, data: unknown) => db.node.upsert({
      where: { loc_memoryId: { loc: 'data', memoryId } },
      update: { data: data as never },
      create: { id: generateId(), memoryId, loc: 'data', name: 'data', nodeType: 'data', data: data as never },
    });
    const hers = (await M.startChat({}, { agentRef: agent.id, scope: 'shared', appRef: app.id, conversationName: 'flow' }, asUser(ann))).chatId;
    // Positive control, asserted on what the turn returns: the same node shape in the shared memory is served to her own turn.
    await put(sharedHome, filed);
    expect((await send(asUser(ann), hers)).systemMessage).toContain('industry=PERSONAL-MEMORY-7426;');
    // N2 (#7503): the same control for the key's own turn. The key has no speaker (multiHumanDataView), so it reads only memory-wide
    // fields (listed in `memoryWideKeys` or declared memory-wide), never `users.<ann>`; with such a value in the shared memory its turn
    // serves it, so the `industry=;` below is the move and not a turn that never reads the memory.
    await put(sharedHome, { industry: 'SHARED-CONTROL-7503', memoryWideKeys: ['industry'] });
    expect((await send(key, sharedChat)).systemMessage).toContain('KEY TURN STAGE industry=SHARED-CONTROL-7503;');
    await put(sharedHome, filed);
    // Moved to her personal memory (her private chat creates it), it is served to nobody: not to her, not to the key.
    await put(sharedHome, {});
    await M.startChat({}, { agentRef: agent.id, scope: 'private', appRef: app.id, conversationName: 'flow' }, asUser(ann));
    const personal = await db.memory.findFirstOrThrow({ where: { class: 'personal', userId: ann, appId: app.id } });
    await put(personal.id, filed);
    expect((await send(asUser(ann), hers)).systemMessage).toContain('industry=;');
    const sent = await send(key, sharedChat);
    expect(sent.systemMessage).toContain('KEY TURN STAGE industry=;');
    const answered = await respond(key, sharedChat, { message: 'ok', data: { 'user.industry': 'x', 'channel.region': 'north' }, onTrack: true });
    expect(JSON.stringify([sent, answered])).not.toContain('PERSONAL-MEMORY-7426');
    expect(JSON.stringify(await db.node.findMany({ where: { memoryId: sharedHome } }))).not.toContain('PERSONAL-MEMORY-7426');
  });

  it('a chat with no stamp, or a null one, is CHAT_NOT_FOUND to the key on both turns (a person\'s turn refuses the missing stamp as CHAT_MEMORY_OUT_OF_SCOPE, which is why the key must not reach it)', async () => {
    const legacy = await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome } });
    const { scope: _scope, ...withoutScope } = legacy.data as Record<string, unknown>;
    for (const data of [withoutScope, { ...withoutScope, scope: null }]) {
      await db.node.update({ where: { id: legacy.id }, data: { data: data as never } });
      const before = await writes();
      for (const call of [() => send(key, sharedChat), () => respond(key, sharedChat)]) expect((await refusal(call())).code).toBe('CHAT_NOT_FOUND');
      // N1 (#7503), closed by #7532: a person's turn on the chat WITHOUT a stamp, and on one stamped `null`, is refused too
      // (the turn's own scope check, same code and message), so "refused for everyone" holds for both.
      expect((await refusal(send(asUser(ann), sharedChat))).code).toBe('CHAT_MEMORY_OUT_OF_SCOPE');
      // #7694: and the respond turn too, which has its own call to the same check (processChatResponse).
      expect((await refusal(respond(asUser(ann), sharedChat))).code).toBe('CHAT_MEMORY_OUT_OF_SCOPE');
      expect(await writes()).toEqual(before);
    }
  });

  it('#7694: a chat whose stamp does not fit its memory is CHAT_MEMORY_OUT_OF_SCOPE to a person on both turns, and nothing is written', async () => {
    // `scope: 'shared'` on a personal memory (plantChat stamps shared), and `scope: 'private'` on the app-class shared memory.
    const personal = await mkMemory({ class: 'personal', userId: ann, appId: app.id, userMemoryOfAgentId: agent.id, createdBy: ann });
    const onPersonal = await plantChat(personal.id, 'mismatch');
    await db.node.updateMany({ where: { loc: sharedChat, memoryId: sharedHome }, data: { data: { scope: 'private', userId: ann, conversationName: 'flow', stageName: 'step' } as never } });
    const before = await writes(personal.id);
    for (const chatId of [onPersonal, sharedChat]) {
      for (const call of [() => send(asUser(ann), chatId), () => respond(asUser(ann), chatId)]) {
        expect((await refusal(call())).code).toBe('CHAT_MEMORY_OUT_OF_SCOPE');
      }
    }
    expect(await writes(personal.id)).toEqual(before);
  });

  it('a chat re-stamped between the admission and the write is refused as CHAT_NOT_FOUND, and nothing is written', async () => {
    const racing = new Proxy(db, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (...args: unknown[]) => {
            await target.node.updateMany({ where: { loc: sharedChat, memoryId: sharedHome }, data: { data: { scope: 'private', userId: ann, conversationName: 'flow', stageName: 'step' } as never } });
            return (target.$transaction as any)(...args);
          };
        }
        const value = (target as any)[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    // N3 (#7503): before the race the admission succeeds on this very chat, so the refusal below is the in-transaction recheck's.
    const chatRow = await db.node.findFirstOrThrow({ where: { loc: sharedChat, memoryId: sharedHome } });
    await expect(admitAppKeyChatTurn(key, chatRow)).resolves.toEqual({ appId: app.id, forUserId: ann });
    expect((await refusal(send({ ...key, db: racing } as Context, sharedChat))).code).toBe('CHAT_NOT_FOUND');
    expect(await messagesOf(sharedChat)).toEqual([]);
  });
});

describe('#7051 through the real request path (the key is resolved by the server, never hand-built)', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createHttpServer(await createServerOnCleanDb());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await closeServerIfStarted(server); });

  const ask = async (query: string, bearer: string) => {
    const response = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify({ query }) });
    return response.json() as Promise<{ data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> }>;
  };

  it('the organization App\'s raw key takes a turn; an unknown chat is CHAT_NOT_FOUND', async () => {
    const ok = await ask(`mutation { sendChatMessage(chatId: "${sharedChat}", userMessage: "hi") { systemMessage } }`, rawKey);
    expect(ok.errors).toBeUndefined();
    expect(ok.data.sendChatMessage.systemMessage).toContain('KEY TURN STAGE');
    const no = await ask(`mutation { sendChatMessage(chatId: "chats:20261217000000-nope-flow", userMessage: "hi") { systemMessage } }`, rawKey);
    expect(no.errors?.[0]?.extensions?.code).toBe('CHAT_NOT_FOUND');
  });

  it('a personal App\'s raw key keeps its owner\'s chat start, and takes no turn, on its own chat or in an organization App\'s shared chat', async () => {
    const owner = await db.user.create({ data: { githubId: 70515, githubUsername: 'owner2-7051', handle: 'owner2-7051', roles: ['READER'] } });
    await db.agent.update({ where: { id: agent.id }, data: { visibility: 'PUBLIC' } }); // a person's own App may install it
    const mine = await M.createApp({}, { agentRef: agent.id, name: 'solo2' }, asUser(owner.id));
    // #7426: the key is minted by its owner through createAppKey, not by repointing an organization App's key.
    const solo = { rawKey: (await M.createAppKey({}, { appRef: mine.id, label: 'solo2' }, asUser(owner.id))).rawKey as string };
    // Control: the key is live and carries its owner's rights, so it starts a chat of its own App for them.
    const own = await ask(`mutation { startChat(agentRef: "${agent.id}", userId: "${owner.id}", scope: shared, conversationName: "flow") { chatId } }`, solo.rawKey);
    expect(own.errors).toBeUndefined();
    // Its turns are as on main: a key with no person signed in may not write an organization-less App's chat (#7051 opens organization Apps only).
    const turn = await ask(`mutation { sendChatMessage(chatId: "${own.data.startChat.chatId}", userMessage: "hi") { systemMessage } }`, solo.rawKey);
    expect(turn.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    const r = await ask(`mutation { sendChatMessage(chatId: "${sharedChat}", userMessage: "hi") { systemMessage } }`, solo.rawKey);
    expect(r.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await db.node.count({ where: { memoryId: sharedHome, loc: { startsWith: `${sharedChat}:messages:` } } })).toBe(0); // loc-scope-ok: scoped to the shared home
  });
});
