/**
 * #6383: a chat door answers a chat whose host memory is SOFT-DELETED exactly as a chat that does not exist. The shared
 * write gate refuses a soft-deleted memory to everyone (cor:dmo:010:04); the chat doors pick the chat through
 * `chatLocFilter`, which narrows by entitlement but not by the memory's liveness, so without `requireChatHostWrite` they
 * would let the gate's bare FORBIDDEN out and tell the caller the memory was deleted (Vera on #6383: wrap such a door).
 * Red on main (f5ebbadf73): the door answers a bare FORBIDDEN ("Forbidden") for the deleted memory's chat.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { chatMutations } from './resolvers.mutation.chat.js';

async function doorAnswer(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return 'OK';
  } catch (e) {
    const err = e as { extensions?: { code?: unknown }; message: string };
    return { code: err.extensions?.code ?? null, message: err.message };
  }
}

let ctx: Context;
let memoryId: string;
const CHAT = 'chats:c6383';

beforeEach(async () => {
  await cleanDb(db);
  const tag = `c6383-${generateId().slice(-8)}`;
  const orgId = (await db.organization.create({ data: { id: generateId(), name: tag, urn: tag } })).id;
  const admin = await db.user.create({ data: { id: generateId(), githubId: Math.floor(Math.random() * 1e9), githubUsername: `${tag}-admin`, roles: ['ADMIN'] } });
  ctx = { workerCredential: null, db, userId: admin.id, roles: ['ADMIN'] };
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'm', urn: `${tag}:m`, organizationId: orgId } })).id;
  await db.node.create({ data: { id: generateId(), memoryId, loc: CHAT, name: 'chat', content: '' } as never });
});

const rename = (chatId: string) => () => chatMutations.updateChatTitle(null, { chatId, title: 'renamed' }, ctx);

describe('#6383 updateChatTitle: a chat in a soft-deleted memory answers as a missing chat', () => {
  it('the platform ADMIN renames the chat while its memory is live', async () => {
    expect(await doorAnswer(rename(CHAT))).toBe('OK');
  });

  it('after the memory is soft-deleted: the same code and message as a chat that does not exist; nothing written', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { deletedAt: new Date() } });
    const missing = await doorAnswer(rename('chats:absent6383'));
    expect(missing).toMatchObject({ code: 'CHAT_NOT_FOUND' });
    expect(await doorAnswer(rename(CHAT))).toEqual(missing);
    expect((await db.node.findFirstOrThrow({ where: { memoryId, loc: CHAT } })).name).toBe('chat');
  });
});

describe('#6383 deleteChat: a chat in a soft-deleted memory answers as a missing chat', () => {
  it('the same code and message as a chat that does not exist; the chat is not deleted', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { deletedAt: new Date() } });
    const del = (chatId: string) => () => chatMutations.deleteChat(null, { chatId }, ctx);
    const missing = await doorAnswer(del('chats:absent6383'));
    expect(missing).toMatchObject({ code: 'CHAT_NOT_FOUND' });
    expect(await doorAnswer(del(CHAT))).toEqual(missing);
    expect((await db.node.findFirstOrThrow({ where: { memoryId, loc: CHAT } })).deletedAt).toBeNull();
  });
});

describe('#6383 the host memory is soft-deleted BETWEEN the door\'s check and chatWriteTx\'s in-transaction re-check', () => {
  it('the in-transaction refusal is CHAT_NOT_FOUND too (Jamir F1 on #6768), and nothing is written', async () => {
    // chatWriteTx reads the memory's appId/isEncrypted after the door's own check and before its transaction: the memory
    // is soft-deleted at that read, so only the in-transaction re-check sees the tombstone.
    const find = db.memory.findUnique.bind(db.memory);
    const spy = vi.spyOn(db.memory, 'findUnique').mockImplementation((async (args: Parameters<typeof find>[0]) => {
      const sel = Object.keys(args.select ?? {}).sort().join(',');
      if (sel === 'appId,isEncrypted' && args.where.id === memoryId) {
        await db.memory.update({ where: { id: memoryId }, data: { deletedAt: new Date() } });
      }
      return find(args);
    }) as unknown as typeof db.memory.findUnique);
    let answer: unknown;
    try {
      answer = await doorAnswer(rename(CHAT));
    } finally {
      spy.mockRestore();
    }
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).deletedAt, 'the transition happened').not.toBeNull();
    expect(answer).toEqual(await doorAnswer(rename('chats:absent6383')));
    expect((await db.node.findFirstOrThrow({ where: { memoryId, loc: CHAT } })).name).toBe('chat');
  });
});

describe('#6383 the remaining difference, on purpose: an admitted author with no access (Wolfgang\'s ruling on #6768)', () => {
  it('FORBIDDEN on the live memory (cor:api:140:03), CHAT_NOT_FOUND once it is soft-deleted (cor:dmo:010:04)', async () => {
    // chatLocFilter admits the chat's author; they are no member of the memory's organization, so the gate refuses and the
    // memory is not readable to them. The two rules together answer them differently before and after the deletion
    // (Rodolfo F1, answered by the ruling); a change to the former-creator carve-out is a separate question for the specs.
    const author = await db.user.create({ data: { id: generateId(), githubId: Math.floor(Math.random() * 1e9), githubUsername: `a6383-${generateId()}`, roles: ['READER'] } });
    await db.node.updateMany({ where: { memoryId, loc: CHAT }, data: { createdBy: author.id } });
    const asAuthor: Context = { workerCredential: null, db, userId: author.id, roles: ['READER'] };
    const renameAs = (chatId: string) => () => chatMutations.updateChatTitle(null, { chatId, title: 'renamed' }, asAuthor);
    expect(await doorAnswer(renameAs(CHAT)), 'live memory: the write denial').toMatchObject({ code: 'FORBIDDEN' });
    await db.memory.update({ where: { id: memoryId }, data: { deletedAt: new Date() } });
    const missing = await doorAnswer(renameAs('chats:absent6383'));
    expect(missing).toMatchObject({ code: 'CHAT_NOT_FOUND' });
    expect(await doorAnswer(renameAs(CHAT)), 'soft-deleted memory: as a missing chat').toEqual(missing);
    expect((await db.node.findFirstOrThrow({ where: { memoryId, loc: CHAT } })).name).toBe('chat');
  });
});

describe('#6383 a caller who READS the host memory but cannot write it keeps FORBIDDEN (#3598, Wolfgang\'s ruling on #6768)', () => {
  it('an org READER who authored the chat: FORBIDDEN, not concealed; nothing written', async () => {
    const reader = await db.user.create({ data: { id: generateId(), githubId: Math.floor(Math.random() * 1e9), githubUsername: `r6383-${generateId()}`, roles: ['READER'] } });
    const mem = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    await db.orgMember.create({ data: { organizationId: mem.organizationId!, userId: reader.id, role: 'READER' } });
    await db.node.updateMany({ where: { memoryId, loc: CHAT }, data: { createdBy: reader.id } });
    const answer = await doorAnswer(() => chatMutations.updateChatTitle(null, { chatId: CHAT, title: 'renamed' }, { workerCredential: null, db, userId: reader.id, roles: ['READER'] }));
    expect(answer).toMatchObject({ code: 'FORBIDDEN' });
    expect((await db.node.findFirstOrThrow({ where: { memoryId, loc: CHAT } })).name).toBe('chat');
  });
});
