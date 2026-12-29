/**
 * #9348 F2 (follow-up of #9308 N1): `deleteChat` reads its scope again under the chat-root lock, and that re-read compares
 * each row's `id`, `role` and `isRunnable`, not the ids alone. The gates (refuseQuestionFamily, assertBatchMutable) judged
 * the rows as the first read saw them, role and isRunnable included; a row whose role or isRunnable changed while the delete
 * waited for the lock was judged as something else. It fails closed (CHAT_TURN_BUSY, retryable) and deletes nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { lockPathForCreateUnder } from '../../../../core/lib/nodeSubtreeLock.js';

const M = resolvers.Mutation as any;
let orgId: string, orgUrn: string, appId: string, agentId: string, systemId: string, ann: string;
const as = (userId: string): Context => ({ db, userId, roles: ['READER'] } as Context);

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { name: 'Chat scope', urn: 'chatscope9348.test' } });
  orgId = org.id; orgUrn = org.urn;
  ann = (await db.user.create({ data: { handle: 'ann9348' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ann, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: orgId, name: 'Chat agent', visibility: 'ORGANIZATION' }, as(ann));
  agentId = agent.id; systemId = agent.systemMemoryId;
  appId = (await db.app.create({ data: { name: 'Tutor', urn: `${orgUrn}:tutor`, organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId: ann, role: 'member' } });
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

const start = (ctx: Context) => M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appId, scope: 'shared' }, ctx);
const send = (ctx: Context, chatId: string) => M.sendChatMessage({}, { chatId, userMessage: 'hello' }, ctx);

async function mutateWhileDeleteWaits(chatId: string, change: (tx: any, messageId: string) => Promise<void>) {
  const root = await chatNodeByLocOrThrow(db, chatId);
  const messages = `${chatId}:messages`;
  const message = await db.node.findFirstOrThrow({ where: { memoryId: root.memoryId, loc: { startsWith: `${messages}:` }, deletedAt: null }, orderBy: { createdAt: 'asc' } });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let holding!: (pid: number) => void;
  const taken = new Promise<number>((r) => { holding = r; });
  const turn = db.$transaction(async (tx) => {
    await lockPathForCreateUnder(tx, root.memoryId, messages, { ownsChannelRoot: root.id });
    holding(await backendPid(tx));
    await held;
    await change(tx, message.id);
  }, { timeout: 30_000 });
  const holderPid = await taken;
  const outcome = M.deleteChat({}, { chatId }, as(ann)).then(() => 'deleted' as const, (e: any) => ({ code: e?.extensions?.code as string, retryable: e?.extensions?.retryable as boolean }));
  // The delete must be parked behind THIS holder; if no waiter ever shows, the poll throws instead of releasing the turn (#9382).
  await waitForLockWaitersBlockedBy(db, holderPid);
  release();
  await turn;
  return { outcome: await outcome, rootId: root.id, messageId: message.id };
}

describe('#9348 F2: the re-read under the chat-root lock compares role and isRunnable, not ids alone', () => {
  it('a message whose role changed while the delete waited fails closed and deletes nothing', async () => {
    const { chatId } = await start(as(ann));
    await send(as(ann), chatId);
    const { outcome, rootId, messageId } = await mutateWhileDeleteWaits(chatId, (tx, id) => tx.node.update({ where: { id }, data: { role: 'changed.role' } }));
    expect(outcome).toEqual({ code: 'CHAT_TURN_BUSY', retryable: true });
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).toBeNull();
    expect((await db.node.findUniqueOrThrow({ where: { id: messageId } })).deletedAt).toBeNull();
  });

  it('a message whose isRunnable changed while the delete waited fails closed and deletes nothing', async () => {
    const { chatId } = await start(as(ann));
    await send(as(ann), chatId);
    const { outcome, rootId, messageId } = await mutateWhileDeleteWaits(chatId, async (tx, id) => {
      const was = (await tx.node.findUniqueOrThrow({ where: { id } })).isRunnable;
      await tx.node.update({ where: { id }, data: { isRunnable: was === true ? false : true } });
    });
    expect(outcome).toEqual({ code: 'CHAT_TURN_BUSY', retryable: true });
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).toBeNull();
    expect((await db.node.findUniqueOrThrow({ where: { id: messageId } })).deletedAt).toBeNull();
  });

  it('control: a wait in which no row changed still deletes the chat', async () => {
    const { chatId } = await start(as(ann));
    await send(as(ann), chatId);
    const { outcome, rootId, messageId } = await mutateWhileDeleteWaits(chatId, async () => {});
    expect(outcome).toBe('deleted');
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).not.toBeNull();
    expect((await db.node.findUniqueOrThrow({ where: { id: messageId } })).deletedAt).not.toBeNull();
  });
});
