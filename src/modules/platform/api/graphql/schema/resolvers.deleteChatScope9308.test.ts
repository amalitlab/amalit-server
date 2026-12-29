/**
 * #9308 items 1 and 2 (follow-ups of #9206 / #8890).
 *
 * Item 1 (security N1): `deleteChat` read the chat's scope (its root and its `:messages` subtree) BEFORE it took the
 * chat-root lock. A turn in flight holds that lock; a message it commits while the delete waits is not in the scope the
 * delete read, so it stayed live under a deleted chat. The scope is read again under the lock; a changed scope fails
 * closed (CHAT_TURN_BUSY, retryable) and deletes nothing, because the gates ran over the first scope only.
 *
 * Item 2: the two `AGENT_CHAT` refusals of a team post cover each other. `resolveChannelTarget` (the door) refuses first
 * and answers the person CHANNEL_KIND_MISMATCH and anyone else the no-match; `withChatRootLock` (the root's own lock) throws
 * for a team post whatever door reached it. One case each that the other cannot answer.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { lockPathForCreateUnder } from '../../../../core/lib/nodeSubtreeLock.js';
import { withChatRootLock } from '../../../lib/chatRoot.js';

const M = resolvers.Mutation as any;
let orgId: string, orgUrn: string, appId: string, agentId: string, systemId: string;
let ann: string, dan: string;
const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra } as Context);

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { name: 'Chat scope', urn: 'chatscope9308.test' } });
  orgId = org.id; orgUrn = org.urn;
  ann = (await db.user.create({ data: { handle: 'ann9308' } })).id;
  dan = (await db.user.create({ data: { handle: 'dan9308' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ann, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: dan, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: orgId, name: 'Chat agent', visibility: 'ORGANIZATION' }, as(ann));
  agentId = agent.id; systemId = agent.systemMemoryId;
  appId = (await db.app.create({ data: { name: 'Tutor', urn: `${orgUrn}:tutor`, organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId: ann, role: 'member' } });
  await db.appMember.create({ data: { appId, userId: dan, role: 'member' } });
  for (const row of [
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts:step', content: 'STAGE', data: {} },
  ]) await db.node.create({ data: { memoryId: systemId, name: row.loc, nodeType: 'system', ...row } });
  await serveEveryAgent(db);
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: null, slug: generateId(), runBy: 'PLATFORM',
  } as never });
});
afterEach(() => sessionKeyCache.clear());

const start = (ctx: Context, args: Record<string, unknown> = {}) =>
  M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appId, ...args }, ctx);
const send = (ctx: Context, chatId: string, userMessage = 'hello') => M.sendChatMessage({}, { chatId, userMessage }, ctx);
const refusal = async (p: Promise<unknown>) => {
  const err: any = await p.then(() => null, (e: unknown) => e);
  expect(err, 'expected a refusal').not.toBeNull();
  return { code: err.extensions?.code ?? err.code, message: String(err.message) };
};
const channelOf = async (chatId: string) => {
  const root = await db.node.findFirstOrThrow({ where: { loc: chatId, nodeType: 'record' }, orderBy: { createdAt: 'asc' } }); // loc-scope-ok: chat ids are unique in these fixtures
  return db.channel.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
};
const footprint = async () => ({
  nodes: await db.node.count(), channels: await db.channel.count(), members: await db.channelMember.count(),
  counters: await db.chatRootCounter.count(),
});

/** Resolves once a backend other than this one is waiting for an advisory lock (the delete, parked on the chat-root lock). */
async function waitForLockWaiter(): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const rows = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`;
    if (Number(rows[0].n) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no backend ever waited for the chat-root lock');
}

describe('#9308 item 1: deleteChat reads its scope again under the chat-root lock', () => {
  /**
   * A turn in flight holds the chat-root lock. `deleteChat` reads its scope, then parks on that lock; the turn commits one more
   * message and lets go. Returns what the delete answered and the rows after.
   */
  async function deleteWhileATurnCommits(chatId: string, opts: { alsoRemoveOne?: boolean } = {}, caller = as(ann)) {
    const root = await chatNodeByLocOrThrow(db, chatId);
    const messages = `${chatId}:messages`;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let holding!: () => void;
    const taken = new Promise<void>((r) => { holding = r; });
    let late = '';
    const turn = db.$transaction(async (tx) => {
      await lockPathForCreateUnder(tx, root.memoryId, messages, { ownsChannelRoot: root.id });
      holding();
      await held;
      const node = await tx.node.create({ data: {
        id: generateId(), memoryId: root.memoryId, loc: `${messages}:999-late`, name: '999-late', nodeType: 'record', content: 'late', seq: 999,
      } });
      late = node.id;
      // A swap: one message of the scope the delete read goes while another arrives, so the scope's size is unchanged.
      if (opts.alsoRemoveOne) {
        const gone = await tx.node.findFirstOrThrow({ where: { memoryId: root.memoryId, loc: { startsWith: `${messages}:` }, deletedAt: null, id: { not: node.id } } });
        await tx.node.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
      }
    }, { timeout: 30_000 });
    await taken;
    const outcome = M.deleteChat({}, { chatId }, caller).then(() => 'deleted' as const, (e: any) => ({ code: e?.extensions?.code as string }));
    await waitForLockWaiter();
    release();
    await turn;
    return { outcome: await outcome, rootId: root.id, lateId: late };
  }

  it('a message committed while the delete waits is not left live under a deleted chat', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await send(as(ann), chatId);
    const { outcome, rootId, lateId } = await deleteWhileATurnCommits(chatId);
    const root = await db.node.findUniqueOrThrow({ where: { id: rootId } });
    const late = await db.node.findUniqueOrThrow({ where: { id: lateId } });
    // The invariant: no live message under a deleted chat.
    expect(!!root.deletedAt && !late.deletedAt, 'a live message under a deleted chat').toBe(false);
    // The build: the changed scope fails closed, nothing is deleted, and the person may delete again.
    expect(outcome).toEqual({ code: 'CHAT_TURN_BUSY' });
    expect(root.deletedAt).toBeNull();
    expect(late.deletedAt).toBeNull();
    expect((await channelOf(chatId)).deletedAt).toBeNull();
    expect(await M.deleteChat({}, { chatId }, as(ann))).toBe(true);
    expect((await db.node.findUniqueOrThrow({ where: { id: lateId } })).deletedAt).not.toBeNull();
    expect((await channelOf(chatId)).deletedAt).not.toBeNull();
  });

  it('a scope of the same size but other rows (one message gone, one arrived) fails closed too', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await send(as(ann), chatId);
    const { outcome, rootId, lateId } = await deleteWhileATurnCommits(chatId, { alsoRemoveOne: true });
    expect(outcome).toEqual({ code: 'CHAT_TURN_BUSY' });
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).toBeNull();
    expect((await db.node.findUniqueOrThrow({ where: { id: lateId } })).deletedAt).toBeNull();
  });

  it('with no turn in flight the scope stands and the delete goes through', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    await send(as(ann), chatId);
    expect(await M.deleteChat({}, { chatId }, as(ann))).toBe(true);
    const root = await chatNodeByLocOrThrow(db, chatId, { includeDeleted: true });
    expect(root.deletedAt).not.toBeNull();
    expect(await db.node.count({ where: { memoryId: root.memoryId, loc: { startsWith: `${chatId}:messages` }, deletedAt: null } })).toBe(0);
  });

  it('a person who may not delete the chat is still told it is not found, and the race path changes nothing for them', async () => {
    const { chatId } = await start(as(ann), { scope: 'private' });
    expect((await refusal(M.deleteChat({}, { chatId }, as(dan)))).code).toBe('CHAT_NOT_FOUND');
  });
});

describe('#9308 item 2: each AGENT_CHAT refusal of a team post holds without the other', () => {
  it('the root\'s own lock refuses a team post for an AGENT_CHAT Channel whatever door reached it, and writes nothing', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const root = await chatNodeByLocOrThrow(db, chatId);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId }, select: { id: true, isEncrypted: true } });
    const before = await footprint();
    let ran = false;
    const err = await withChatRootLock(db, { id: root.id, memoryId: root.memoryId, loc: root.loc } as never, memory, async () => { ran = true; return { value: null }; }, { asChannel: true })
      .then(() => null, (e: any) => e);
    expect(err?.extensions?.code).toBe('CHANNEL_KIND_MISMATCH');
    expect(ran).toBe(false);
    expect(await footprint()).toEqual(before);
  });

  it('the door refuses a team post before the root is touched: a reader who is no member gets the no match, not the kind the root\'s lock would name', async () => {
    const { chatId } = await start(as(ann), { scope: 'shared' });
    const ch = await channelOf(chatId);
    const missing = await refusal(M.createChannelMessage({}, { channelRef: generateId(), body: 'x' }, as(dan)));
    const got = await refusal(M.createChannelMessage({}, { channelRef: ch.id, body: 'x' }, as(dan)));
    expect(got).toEqual(missing);
    expect(got.code).toBe('CHANNEL_NOT_FOUND');
  });
});
