/**
 * #6383: a chat door answers a chat whose host memory is SOFT-DELETED exactly as a chat that does not exist. The shared
 * write gate refuses a soft-deleted memory to everyone (cor:dmo:010:04); the chat doors pick the chat through
 * `chatLocFilter`, which narrows by entitlement but not by the memory's liveness, so without `requireChatHostWrite` they
 * would let the gate's bare FORBIDDEN out and tell the caller the memory was deleted (Vera on #6383: wrap such a door).
 * Red on main (f5ebbadf73): the door answers a bare FORBIDDEN ("Forbidden") for the deleted memory's chat.
 */
import { beforeEach, describe, expect, it } from 'vitest';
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
  ctx = { db, userId: admin.id, roles: ['ADMIN'] };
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
