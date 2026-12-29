/**
 * #8890 (#6382 C6a): new chats are Channels (plan 5.1, 5.2; hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge).
 *
 * Red on main 1a5d459283, where a chatbot chat has no Channel row:
 *   - a chat a signed-in person starts has an `AGENT_CHAT` Channel at its root, named by its root's segment, and exactly two
 *     members, the person and the seated Worker (the Agent's first non-retired Worker in the chat's App); one an App key
 *     starts for a user has the user and the Worker; one an App key starts for a visitor has the Worker alone;
 *   - the seated Worker's member row carries the chat's script state (the engine row stays its twin), sealed in an
 *     encrypted memory, and a turn reads it back; with the memory closed, a start and an adoption refuse and write no
 *     Channel row;
 *   - a generic `updateNode` on one of its messages is refused LOC_PROTECTED (today it succeeds);
 *   - two concurrent sends get distinct seqs, and the Channel's `lastSeq` is the higher;
 *   - a chat with no Channel (started before #8890) gets its Channel and members on its next turn, before the turn writes;
 *   - `deleteChat` deletes the Channel with the chat, for whoever could delete the chat before and nobody else;
 *   - `myChats` still lists the chat; the team-channel surface never does (`channels`, `channel`) and refuses to post into
 *     it (CHANNEL_KIND_MISMATCH);
 *   - the turn's Agent is the seated Worker's;
 *   - a start whose Agent has no Worker in the App (data the Worker reconcile has not reached) seats none and still runs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolveChatHomeAgent } from '../../../lib/chatHomeAgent.js';
import { publishAgentImport } from '../../../controller/operations/publishAgentImport.js';
import { encryptWithSecret } from '../../../test/encryptMemoryWithSecret.js';
import { assertLocWritable } from '../../../../core/lib/protectedLoc.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let orgId: string, orgUrn: string, appId: string, agentId: string, systemId: string, otherAgentId: string;
let ann: string, carol: string;
let worker: string;
const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra } as Context);
const key = (): Context => ({ db, appId, roles: [] } as unknown as Context);

/** A nameless PLATFORM Worker of the pair, as an install makes one (W3). */
const makeWorker = async (forAgent: string) => (await db.worker.create({ data: {
  ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: forAgent, name: null, slug: generateId(), runBy: 'PLATFORM',
} as never })).id;

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { name: 'Chat channels', urn: 'chat8890.test' } });
  orgId = org.id; orgUrn = org.urn;
  ann = (await db.user.create({ data: { handle: 'ann8890' } })).id;
  carol = (await db.user.create({ data: { handle: 'carol8890' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ann, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: orgId, name: 'Chat agent', visibility: 'ORGANIZATION' }, as(ann));
  agentId = agent.id; systemId = agent.systemMemoryId;
  appId = (await db.app.create({ data: { name: 'Tutor', urn: `${orgUrn}:tutor`, organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  otherAgentId = (await M.createAgent({}, { orgRef: orgId, name: 'Other agent', visibility: 'ORGANIZATION' }, as(ann))).id;
  await db.appAgent.create({ data: { appId, agentId: otherAgentId } });
  await db.appMember.create({ data: { appId, userId: ann, role: 'member' } });
  for (const row of [
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts:step', content: 'CHANNEL STAGE', data: {} },
  ]) await db.node.create({ data: { memoryId: systemId, name: row.loc, nodeType: 'system', ...row } });
  await serveEveryAgent(db);
  worker = await makeWorker(agentId);
  await makeWorker(otherAgentId);
});
afterEach(() => sessionKeyCache.clear());

const start = (ctx: Context, args: Record<string, unknown> = {}) =>
  M.startChat({}, { agentRef: agentId, conversationName: 'flow', ...(ctx.appId ? {} : { appRef: appId }), ...args }, ctx);
const send = (ctx: Context, chatId: string, userMessage = 'hello') => M.sendChatMessage({}, { chatId, userMessage }, ctx);
const refusal = async (p: Promise<unknown>) => {
  const err: any = await p.then(() => null, (e: unknown) => e);
  expect(err, 'expected a refusal').not.toBeNull();
  return { code: err.extensions?.code ?? err.code, message: String(err.message) };
};
/** The chat's Channel, its root found live or deleted (a deleted chat's Channel is asked about too). */
const channelOf = async (chatId: string) => {
  const root = await db.node.findFirstOrThrow({ where: { loc: chatId, nodeType: 'record' }, orderBy: { createdAt: 'asc' } }); // loc-scope-ok: chat ids are unique in these fixtures
  return db.channel.findUnique({ where: { chatRootNodeId: root.id }, include: { members: true } });
};
/** Its live members, the person first (both rows are written in one statement, so their timestamps tie). */
const membersOf = (ch: { members: Array<{ userId: string | null; workerId: string | null; removedAt: Date | null }> }) =>
  ch.members.filter((m) => !m.removedAt)
    .map((m) => (m.userId ? { userId: m.userId } : { workerId: m.workerId }))
    .sort((a, b) => Number('workerId' in a) - Number('workerId' in b));
const footprint = async () => ({
  nodes: await db.node.count(), channels: await db.channel.count(), members: await db.channelMember.count(),
  counters: await db.chatRootCounter.count(),
});
const personalHome = async () =>
  (await M.createMemoryInApp({}, { appRef: appId, agentRef: agentId, memoryClass: 'personal' }, as(ann))).id as string;

describe('#8890 a new chat is a Channel with its members', () => {
  it('a chat a signed-in person starts: an AGENT_CHAT Channel at its root, the person and the seated Worker', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = await channelOf(chatId);
    expect(ch).toMatchObject({ kind: 'AGENT_CHAT', loc: chatId, name: chatId.slice('chats:'.length), lastSeq: 0, deletedAt: null });
    expect(membersOf(ch!)).toEqual([{ userId: ann }, { workerId: worker }]);
  });

  it('a chat an App key starts for a user: the user and the Worker', async () => {
    const { chatId } = await start(key(), { userId: ann, scope: 'shared' });
    expect(membersOf((await channelOf(chatId))!)).toEqual([{ userId: ann }, { workerId: worker }]);
  });

  it('a chat an App key starts for a visitor with no account: the Worker alone, and no row with neither', async () => {
    const memory = await db.memory.create({ data: {
      id: generateId(), urn: `${orgUrn}:visit-${generateId().slice(-6)}`, name: 'visit', class: 'app', appId,
      userMemoryOfAgentId: agentId, organizationId: orgId,
    } as never });
    const session = await db.session.create({ data: {
      id: generateId(), appId, userId: null, agentId, memoryId: memory.id, type: 'CHATBOT', startedAt: new Date(),
    } as never });
    const { chatId } = await M.startChat({}, { agentRef: agentId, conversationName: 'flow' }, { db, appId, sessionId: session.id, roles: [] } as unknown as Context);
    const ch = (await channelOf(chatId))!;
    expect(membersOf(ch)).toEqual([{ workerId: worker }]);
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: null, workerId: null } })).toBe(0);
  });

  it('seats the first non-retired Worker of the Agent in the App', async () => {
    await db.worker.update({ where: { id: worker }, data: { retiredAt: new Date() } });
    const second = await makeWorker(agentId);
    const { chatId } = await start(as(ann), { scope: 'shared' });
    expect(membersOf((await channelOf(chatId))!)).toEqual([{ userId: ann }, { workerId: second }]);
  });

  it('a start whose Agent has no Worker in the App (data W3 to W5 have not reached) opens the Channel with the person alone', async () => {
    await db.worker.updateMany({ where: { agentId }, data: { retiredAt: new Date() } });
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    expect(membersOf(ch)).toEqual([{ userId: ann }]);
    expect((await send(as(ann), chatId)).systemMessage).toContain('CHANNEL STAGE');
  });
});

describe('#8890 the script state lives on the seated Worker', () => {
  it('in a plain memory: the member carries the state the engine row carries, and a turn reads it', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const root = await chatNodeByLocOrThrow(db, chatId);
    const member = await db.channelMember.findFirstOrThrow({ where: { workerId: worker, channel: { chatRootNodeId: root.id } } });
    expect(member.scriptState).toMatchObject({ conversationName: 'flow', stageName: 'step' });
    expect(member.scriptState).toEqual((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state);
    expect((await send(as(ann), chatId)).systemMessage).toContain('CHANNEL STAGE');
  });

  it('in an encrypted memory: sealed, and it round-trips through a turn', async () => {
    const personal = await personalHome();
    await db.memory.update({ where: { id: personal }, data: { isEncrypted: true } });
    sessionKeyCache.set(generateId(), personal, generateDataKey(), { memoryClass: 'private' });
    const { chatId } = await start(as(ann), { memoryRef: personal });
    const root = await chatNodeByLocOrThrow(db, chatId);
    const member = await db.channelMember.findFirstOrThrow({ where: { workerId: worker, channel: { chatRootNodeId: root.id } } });
    expect(Object.keys(member.scriptState as object)).toEqual(['__enc']);
    expect(JSON.stringify(member.scriptState)).not.toContain('flow');
    expect((await send(as(ann), chatId)).systemMessage).toContain('CHANNEL STAGE');
  });

  it('encrypting the memory later seals the member\'s state with the engine row\'s, and a turn still reads it', async () => {
    // Only a private memory is encrypted (D-2026-07-06-B); #5027 takes one as a named home.
    const personal = (await M.createMemoryInApp({}, { appRef: appId, agentRef: agentId, memoryClass: 'private' }, as(ann))).id as string;
    const { chatId } = await start(as(ann), { memoryRef: personal });
    const root = await chatNodeByLocOrThrow(db, chatId);
    const dataKey = generateDataKey();
    await encryptWithSecret(null, { memoryRef: personal, dataKey: dataKey.raw.toString('base64') }, as(ann));
    const member = await db.channelMember.findFirstOrThrow({ where: { workerId: worker, channel: { chatRootNodeId: root.id } } });
    const engine = await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
    for (const state of [member.scriptState, engine.state]) {
      expect(Object.keys(state as object)).toEqual(['__enc']);
      expect(JSON.stringify(state)).not.toContain('flow');
    }
    sessionKeyCache.set(generateId(), personal, dataKey, { memoryClass: 'private' });
    expect((await send(as(ann), chatId)).systemMessage).toContain('CHANNEL STAGE');
  });

  it('with the memory closed, a start refuses as the memory read does and writes no Channel row', async () => {
    const personal = await personalHome();
    await db.memory.update({ where: { id: personal }, data: { isEncrypted: true } });
    const before = await footprint();
    expect(await refusal(start(as(ann), { memoryRef: personal }))).toMatchObject({ code: 'ENTRY_CONDITION_FAILED' });
    expect(await footprint()).toEqual(before);
  });
});

describe('#8890 the chat Channel protects its messages and carries the sequence', () => {
  it('a generic updateNode on one of its messages is refused LOC_PROTECTED', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await send(as(ann), chatId);
    const root = await chatNodeByLocOrThrow(db, chatId);
    const message = await db.node.findFirstOrThrow({ where: { memoryId: root.memoryId, loc: { startsWith: `${chatId}:messages:` }, seq: { not: null } } });
    expect((await refusal(M.updateNode({}, { input: { ref: message.id, content: 'rewritten' } }, as(ann)))).code).toBe('LOC_PROTECTED');
  });

  it('two concurrent sends get distinct seqs; the Channel\'s lastSeq is the higher', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await Promise.all([send(as(ann), chatId, 'one'), send(as(ann), chatId, 'two')]);
    const root = await chatNodeByLocOrThrow(db, chatId);
    const seqs = (await db.node.findMany({
      where: { memoryId: root.memoryId, loc: { startsWith: `${chatId}:messages:` }, nodeType: 'record', seq: { not: null } },
      select: { seq: true },
    })).map((n) => n.seq!);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect((await channelOf(chatId))!.lastSeq).toBe(Math.max(...seqs));
  });
});

describe('#8890 a chat started before its Channel existed is adopted on its next turn', () => {
  const unChannel = async (chatId: string) => {
    const root = await chatNodeByLocOrThrow(db, chatId);
    await db.channel.delete({ where: { chatRootNodeId: root.id } });
    return root;
  };

  it('gets its Channel, its starter and its Worker, the script state and the sequence, before the turn writes', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await send(as(ann), chatId);
    const root = await unChannel(chatId);
    const engine = (await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state;
    await send(as(ann), chatId, 'again');
    const ch = (await channelOf(chatId))!;
    expect(ch.kind).toBe('AGENT_CHAT');
    expect(membersOf(ch)).toEqual([{ userId: ann }, { workerId: worker }]);
    const top = await db.node.aggregate({ where: { memoryId: root.memoryId, loc: { startsWith: `${chatId}:messages:` }, nodeType: 'record' }, _max: { seq: true } });
    expect(ch.lastSeq).toBe(top._max.seq);
    expect(ch.members.find((m) => m.workerId === worker)!.scriptState).toEqual(
      (await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state,
    );
    expect(engine).toBeTruthy();
  });

  it('the seat is the Agent the chat list chooses, after a start and after an adoption (the list needs no seat arm)', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const listedUnder = async (agent: string) =>
      ((await Q.myChatsPage({}, { agentRef: agent, limit: 50 }, as(ann))).items as Array<{ loc: string }>).some((c) => c.loc === chatId);
    const seatAgent = async () => {
      const root = await chatNodeByLocOrThrow(db, chatId);
      const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
      return (await resolveChatHomeAgent(db, memory, undefined, root.id)).agent?.id;
    };
    expect([await seatAgent(), await listedUnder(agentId), await listedUnder(otherAgentId)]).toEqual([agentId, true, false]);
    await unChannel(chatId);
    await send(as(ann), chatId);
    expect(membersOf((await channelOf(chatId))!)).toEqual([{ userId: ann }, { workerId: worker }]);
    expect([await seatAgent(), await listedUnder(agentId), await listedUnder(otherAgentId)]).toEqual([agentId, true, false]);
  });

  it('with its encrypted memory closed, the turn refuses and adopts nothing', async () => {
    const personal = await personalHome();
    await db.memory.update({ where: { id: personal }, data: { isEncrypted: true } });
    sessionKeyCache.set(generateId(), personal, generateDataKey(), { memoryClass: 'private' });
    const { chatId } = await start(as(ann), { memoryRef: personal });
    await unChannel(chatId);
    sessionKeyCache.clear();
    await expect(send(as(ann), chatId)).rejects.toBeDefined();
    expect(await channelOf(chatId)).toBeNull();
  });
});

describe('#8890 deleteChat deletes the Channel with the chat; its gate does not change', () => {
  it('the starter deletes it, and the Channel reads deleted', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await send(as(ann), chatId);
    expect(await M.deleteChat({}, { chatId }, as(ann))).toBe(true);
    expect((await channelOf(chatId))!.deletedAt).not.toBeNull();
  });

  it('a deleted chat is still restored from the trash, and its next turn makes the Channel live again', async () => {
    const { recoveryMutations } = await import('../../../../core/api/graphql/schema/resolvers.recovery.js');
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await M.deleteChat({}, { chatId }, as(ann));
    const root = await db.node.findFirstOrThrow({ where: { loc: chatId, nodeType: 'record' } }); // loc-scope-ok: unique in this fixture
    await recoveryMutations.restoreNode(null, { nodeRef: root.id }, as(ann, { roles: ['ADMIN'] }));
    expect((await db.node.findUniqueOrThrow({ where: { id: root.id } })).deletedAt).toBeNull();
    await send(as(ann), chatId);
    expect((await channelOf(chatId))!.deletedAt).toBeNull();
  });

  it('a person who could not delete it before still cannot', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    expect((await refusal(M.deleteChat({}, { chatId }, as(carol)))).code).toBe('CHAT_NOT_FOUND');
    expect((await channelOf(chatId))!.deletedAt).toBeNull();
  });
});

describe('#8890 the two surfaces take one kind each', () => {
  it('myChats lists the chat; channels and channel do not return it', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    const listed = ((await Q.myChatsPage({}, { agentRef: agentId, limit: 50 }, as(ann))).items as any[]).map((c) => c.loc);
    expect(listed).toContain(chatId);
    const channels = await Q.channels({}, { filter: { appRef: appId } }, as(ann));
    expect((channels.items as any[]).map((c) => c.id)).not.toContain(ch.id);
    expect(await Q.channel({}, { ref: ch.id }, as(ann))).toBeNull();
  });

  it('a team post into the chat\'s Channel is refused CHANNEL_KIND_MISMATCH and writes nothing', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    const before = await footprint();
    expect((await refusal(M.createChannelMessage({}, { channelRef: ch.id, body: 'team post' }, as(ann)))).code).toBe('CHANNEL_KIND_MISMATCH');
    expect(await footprint()).toEqual(before);
  });

  it('another reader of the memory gets a missing Channel\'s no match for a private chat\'s Channel, never the kind', async () => {
    const dan = (await db.user.create({ data: { handle: 'dan8890' } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: dan, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId, userId: dan, role: 'member' } });
    const { chatId } = await start(as(ann), { scope: 'private' });
    const ch = (await channelOf(chatId))!;
    const missing = await refusal(M.createChannelMessage({}, { channelRef: generateId(), body: 'x' }, as(dan)));
    expect(missing.code).toBe('CHANNEL_NOT_FOUND');
    expect(await refusal(M.createChannelMessage({}, { channelRef: ch.id, body: 'x' }, as(dan)))).toEqual(missing);
  });

  it('a shared chat\'s Channel: a reader of the memory who is not its member gets the missing Channel\'s no match, never the kind', async () => {
    const dan = (await db.user.create({ data: { handle: 'dan8890s' } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: dan, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId, userId: dan, role: 'member' } });
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    const missing = await refusal(M.createChannelMessage({}, { channelRef: generateId(), body: 'x' }, as(dan)));
    expect(await refusal(M.createChannelMessage({}, { channelRef: ch.id, body: 'x' }, as(dan)))).toEqual(missing);
    // the chat's own person does learn the kind
    expect((await refusal(M.createChannelMessage({}, { channelRef: ch.id, body: 'x' }, as(ann)))).code).toBe('CHANNEL_KIND_MISMATCH');
  });

  it('updateChannel and deleteChannel never change a chat\'s Channel: the person is told the kind, others get no match, nothing is written', async () => {
    const dan = (await db.user.create({ data: { handle: 'dan8890w' } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: dan, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId, userId: dan, role: 'member' } });
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    const before = await footprint();
    expect((await refusal(M.deleteChannel({}, { ref: ch.id }, as(ann)))).code).toBe('CHANNEL_KIND_MISMATCH');
    expect((await refusal(M.updateChannel({}, { ref: ch.id, input: { name: 'renamed' } }, as(ann)))).code).toBe('CHANNEL_KIND_MISMATCH');
    const missing = await refusal(M.deleteChannel({}, { ref: generateId() }, as(dan)));
    expect(await refusal(M.deleteChannel({}, { ref: ch.id }, as(dan)))).toEqual(missing);
    expect(await refusal(M.updateChannel({}, { ref: ch.id, input: { name: 'renamed' } }, as(dan)))).toEqual(
      await refusal(M.updateChannel({}, { ref: generateId(), input: { name: 'renamed' } }, as(dan))));
    expect(await footprint()).toEqual(before);
    const after = (await channelOf(chatId))!;
    expect(after.deletedAt).toBeNull();
    expect(after.name).toBe(ch.name);
  });

  it('a writer of the host memory cannot move a chat\'s seat through the membership doors (security P2-1): the Agent that answers stays', async () => {
    const dan = (await db.user.create({ data: { handle: 'dan8890m' } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: dan, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId, userId: dan, role: 'member' } });
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    const seatRow = ch.members.find((m) => m.workerId === worker && !m.removedAt)!;
    const otherWorker = await db.worker.findFirstOrThrow({ where: { appId, agentId: otherAgentId, retiredAt: null } });
    const seatAgent = async () => {
      const root = await chatNodeByLocOrThrow(db, chatId);
      const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
      return (await resolveChatHomeAgent(db, memory, undefined, root.id)).agent?.id;
    };
    const before = await footprint();
    expect((await refusal(M.removeChannelMember({}, { memberId: seatRow.id }, as(dan)))).code).toBe('FORBIDDEN');
    expect((await refusal(M.addChannelMember({}, { channelRef: ch.id, workerRef: otherWorker.id }, as(dan)))).code).toBe('FORBIDDEN');
    expect(await footprint()).toEqual(before);
    expect(await seatAgent()).toBe(agentId);
    // people's membership stays on the host memory's gate: the person may leave, and the seat is untouched
    expect(await M.leaveChannel({}, { channelRef: ch.id }, as(ann))).toBe(true);
    expect(await seatAgent()).toBe(agentId);
  });

  it('the seated Worker cannot leave its chat\'s Channel either (a Worker-session caller): FORBIDDEN, the seat stays', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    const session = await db.session.create({ data: { id: generateId(), appId, userId: ann, workerId: worker, agentId, type: 'DEVELOPER', startedAt: new Date() } });
    const wctx = as(ann, { appId, sessionId: session.id });
    expect((await refusal(M.leaveChannel({}, { channelRef: ch.id }, wctx))).code).toBe('FORBIDDEN');
    expect(membersOf((await channelOf(chatId))!)).toEqual([{ userId: ann }, { workerId: worker }]);
  });

  it('the team read doors take no chat Channel: the person is told the kind, another reader gets the missing Channel\'s no match', async () => {
    const dan = (await db.user.create({ data: { handle: 'dan8890r' } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: dan, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId, userId: dan, role: 'member' } });
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    expect((await refusal(Q.channelMessages({}, { channelRef: ch.id }, as(ann)))).code).toBe('CHANNEL_KIND_MISMATCH');
    expect((await refusal(Q.channelMessageSearch({}, { channelRef: ch.id, query: 'hello' }, as(ann)))).code).toBe('CHANNEL_KIND_MISMATCH');
    const missing = await refusal(Q.channelMessages({}, { channelRef: generateId() }, as(dan)));
    expect(await refusal(Q.channelMessages({}, { channelRef: ch.id }, as(dan)))).toEqual(missing);
  });

  it('the membership doors (C4) take a chat\'s Channel on the host memory\'s gate (QAGQ = A): myChannels lists it, the person reads their row', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = (await channelOf(chatId))!;
    const mine = await Q.myChannels({}, {}, as(ann));
    expect((mine.items as Array<{ channelId: string; userId: string | null }>).filter((m) => m.channelId === ch.id).map((m) => m.userId)).toEqual([ann]);
    expect(await Q.myChannelMembership({}, { channelRef: ch.id }, as(ann))).toMatchObject({ channelId: ch.id, userId: ann });
  });

  it('a chat turn\'s exemption is its own Channel only: a team Channel on the path still refuses it', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const root = await chatNodeByLocOrThrow(db, chatId);
    const team = await ensureChannelWithRoot(db, { memoryId: root.memoryId, loc: 'chats:team', name: 'team', createdBy: ann });
    await expect(assertLocWritable(db, root.memoryId, [`${chatId}:messages`], 'create under', undefined, root.id)).resolves.toBeUndefined();
    await expect(assertLocWritable(db, root.memoryId, ['chats:team:messages'], 'create under', undefined, root.id))
      .rejects.toMatchObject({ extensions: { code: 'LOC_PROTECTED' } });
    await expect(assertLocWritable(db, root.memoryId, ['chats:team:messages'], 'create under', undefined, team.rootId)).resolves.toBeUndefined();
  });

  it('the turn\'s Agent is the seated Worker\'s, whatever the chat\'s recorded Agent says', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const root = await chatNodeByLocOrThrow(db, chatId);
    await db.chatRootCounter.update({ where: { chatRootNodeId: root.id }, data: { agentId: otherAgentId } });
    const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
    expect((await resolveChatHomeAgent(db, memory, undefined, root.id)).agent?.id).toBe(agentId);
  });
});

describe('#8890 x W5 (Holger\'s gap 4): a chat with a licensed imported Agent seats its Worker', () => {
  it('the importer\'s App has the derived Worker (W5), and the chat seats it', async () => {
    const parent = await M.createAgent({}, { orgRef: orgId, name: 'Parent', visibility: 'ORGANIZATION' }, as(ann));
    await M.installAgentIntoApp({}, { appRef: appId, agentRef: parent.id }, as(ann));
    const child = await M.createAgent({}, { orgRef: orgId, name: 'Child', visibility: 'ORGANIZATION' }, as(ann));
    for (const row of [
      { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
      { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
      { loc: 'prompts:step', content: 'CHILD STAGE', data: {} },
    ]) await db.node.create({ data: { memoryId: child.systemMemoryId, name: row.loc, nodeType: 'system', ...row } });
    await db.agentOrgGrant.create({ data: { orgId, agentId: child.id, activatedAt: new Date() } });
    await publishAgentImport(db, { parentAgentId: parent.id, importedAgentId: child.id, position: 100, actorId: ann } as never);
    await serveEveryAgent(db);
    const derived = await db.worker.findFirstOrThrow({ where: { appId, agentId: child.id, retiredAt: null } });
    expect(derived.viaImportOfAgentId).toBe(parent.id);
    const { chatId } = await M.startChat({}, { agentRef: child.id, conversationName: 'flow', appRef: appId, scope: 'shared' }, as(ann));
    expect(membersOf((await channelOf(chatId))!)).toEqual([{ userId: ann }, { workerId: derived.id }]);
  });
});
