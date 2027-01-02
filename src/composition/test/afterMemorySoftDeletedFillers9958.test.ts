/**
 * amalit-server#9958 F5 (the #9912 SECURITY seat, P3): `core`'s slot `afterMemorySoftDeleted` now also removes the chatbot
 * values kept with the deleted memory (#6332 A5). The production composition and the platform test fill each provide it;
 * both must provide the one function that does it (`platformAfterMemorySoftDeleted`), so that no filler can skip the value
 * delete, and that function must remove them.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { platformAfterMemorySoftDeleted } from '../../modules/platform/lib/memorySoftDeleted.js';

const SRC = join(import.meta.dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : sourceFiles(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe('#9958 F5: every filler of afterMemorySoftDeleted is platformAfterMemorySoftDeleted', () => {
  it('each provide() of the slot for platform passes that one function, in the composition and in the platform fill', () => {
    const fillers = sourceFiles(SRC).flatMap((file) => {
      const text = readFileSync(file, 'utf8');
      return [...text.matchAll(/provide\(\s*'afterMemorySoftDeleted'[^\n]*/g)].map((m) => ({ file: relative(SRC, file), line: m[0] }));
    });
    // The two that fill it for `platform` provide the one function; the memory-only server has no `platform`, so nothing to
    // remove; the test helper puts back whatever filler it kept. A new filler fails here until it is judged.
    expect(Object.fromEntries(fillers.map((f) => [f.file, f.line]))).toEqual({
      'composition/hooks.ts': expect.stringContaining('platformAfterMemorySoftDeleted'),
      'modules/platform/test/fill.ts': expect.stringContaining('platformAfterMemorySoftDeleted'),
      'composition/memoryOnly/answers.ts': expect.stringContaining('nothingToDo'),
      'composition/test/memoryChangeFillers.ts': expect.stringContaining('softDeleted'),
    });
    expect(fillers).toHaveLength(4);
  });

  describe('the function removes the values kept with the memory and those of its chats', () => {
    let app: string, memoryId: string, otherMemoryId: string, userId: string;
    beforeEach(async () => {
      await cleanDb(db);
      const org = await db.organization.create({ data: { id: generateId(), name: 'f5', urn: `f5-${generateId()}` } });
      const user = await db.user.create({ data: { id: generateId(), handle: `f5-${generateId()}` } });
      userId = user.id;
      app = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Tutor', urn: `${org.urn}:tutor` } })).id;
      const memory = (slug: string) => db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'ORGANIZATION' } });
      memoryId = (await memory('gone')).id;
      otherMemoryId = (await memory('kept')).id;
      for (const [id, key] of [[memoryId, 'gone'], [otherMemoryId, 'kept']] as const) {
        await db.chatbotValue.create({ data: { appId: app, scope: 'APP', memoryId: id, userId: user.id, shared: false, key, value: key, writtenByKind: 'AGENT' } });
      }
    });

    it('removes only the deleted memory\'s values', async () => {
      await db.$transaction((tx) => platformAfterMemorySoftDeleted(tx, { memoryId }));
      expect((await db.chatbotValue.findMany({ where: { appId: app }, select: { key: true } })).map((r) => r.key)).toEqual(['kept']);
    });

    // #10046 F8: the title says "and those of its chats"; the rows above are App-scope ones, so dropping the `channel` arm of the
    // delete would stay green there. These are chat values: one kept with the deleted memory's chat, one kept with ANOTHER
    // memory in that chat (a chat moved here, security P3 2 on #9777), and a chat of the other memory that must stay.
    it('removes the values of the deleted memory\'s chats, whichever memory keeps them, and only those', async () => {
      const chat = async (mid: string, loc: string) => {
        const root = await db.node.create({ data: { memoryId: mid, loc, name: loc, nodeType: 'chat', data: {}, createdBy: userId } });
        return (await db.channel.create({ data: { memoryId: mid, loc, name: loc, chatRootNodeId: root.id, createdBy: userId } })).id;
      };
      const goneChat = await chat(memoryId, 'chat:gone'), keptChat = await chat(otherMemoryId, 'chat:kept');
      const chatValue = (channelId: string, kept: string, key: string) => db.chatbotValue.create({ data: { appId: app, scope: 'CHANNEL', channelId, memoryId: kept, key, value: key, writtenByKind: 'AGENT' } });
      await chatValue(goneChat, memoryId, 'chat-gone-with-memory');
      await chatValue(goneChat, otherMemoryId, 'chat-gone-kept-elsewhere');
      await chatValue(keptChat, otherMemoryId, 'chat-kept');
      await db.$transaction((tx) => platformAfterMemorySoftDeleted(tx, { memoryId }));
      expect((await db.chatbotValue.findMany({ where: { appId: app }, select: { key: true }, orderBy: { key: 'asc' } })).map((r) => r.key)).toEqual(['chat-kept', 'kept']);
    });
  });
});
