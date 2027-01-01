/**
 * amalit-server#6332 Slice A5, the memory merge (item 13; QAOG, Holger 2026-12-29: a chat's values move with it;
 * hrn:node:hadronmemory.com:specs:cor:cht:010:02, "Cloning and merging"), through the real `mergeMemories`:
 *   - the moved chat still reads its `channel.` and `channel.user.` values, and no row names the source memory;
 *   - the other values kept with the source memory are deleted with it (`deleteSourceMem`), and stay when it is kept;
 *   - a merge that fails halfway changes no value of the chat it could not move (each Channel moves, values and all, in
 *     its own transaction);
 *   - a row of the chat kept with a third memory stays that memory's;
 *   - a forged pair (the same place kept with both memories) is settled by the later write, a tie keeping the target's row,
 *     and the line logged names the two memories and the count only;
 *   - the merge's refusals (App-class and encrypted memories) are unchanged, and a refused merge moves no value.
 *
 * Red on the A4 head 8f9ea511, where `rehome` moves the Channel row only: the chat's values stay kept with the source
 * (a row names the source memory), and the source's own values outlive its delete. The turn's read is a guard there: it
 * finds a chat's `channel.` rows by the chat, whatever memory they are kept with.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { log } from '../../shared/lib/log/index.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { moveChatbotValuesOfChat, readChatbotValues } from '../../modules/platform/lib/chatbotValues/store.js';

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const as = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;

let org: { id: string; urn: string };
let admin: string;
let other: string;
let app: string;
let src: { id: string; urn: string };
let tgt: { id: string; urn: string };

const knowledge = (slug: string) =>
  db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'ORGANIZATION' }, select: { id: true, urn: true } });
const channelIn = async (memoryId: string, loc: string, members: string[] = [admin]) => {
  const { channel } = await ensureChannelWithRoot(db, { memoryId, loc, name: loc.split(':').pop()!, createdBy: admin });
  for (const userId of members) await db.channelMember.create({ data: { channelId: channel.id, userId } });
  return channel.id;
};
type Row = { scope: 'APP' | 'CHANNEL'; channelId?: string; memoryId?: string; userId?: string; key: string };
const value = async (row: Row) => (await db.chatbotValue.create({ data: {
  appId: app, scope: row.scope, channelId: row.channelId ?? null, memoryId: row.memoryId ?? null,
  userId: row.userId ?? null, shared: row.userId ? false : null, key: row.key, value: { v: row.key }, writtenByKind: 'AGENT',
} })).id;
const rows = async (key: string) => db.chatbotValue.findMany({ where: { key }, select: { id: true, memoryId: true, channelId: true }, orderBy: { id: 'asc' } });
const merge = (deleteSourceMem: boolean) => M.mergeMemories({}, { input: { source: src.id, target: tgt.id, deleteSourceMem } }, as(admin));
async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return 'OK'; } catch (e) { return String((e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message); }
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'cvmm', urn: `cvmm-${t}` } });
  admin = (await db.user.create({ data: { id: generateId(), githubId: 633201, githubUsername: `cvmm-admin-${t}`, handle: `cvmm-admin-${t}` } })).id;
  other = (await db.user.create({ data: { id: generateId(), githubId: 633202, githubUsername: `cvmm-other-${t}`, handle: `cvmm-other-${t}` } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin, role: 'ADMIN' },
    { organizationId: org.id, userId: other, role: 'CONTRIBUTOR' },
  ] });
  app = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Tutor', urn: `${org.urn}:tutor` } })).id;
  src = await knowledge('src');
  tgt = await knowledge('tgt');
});

describe('#6332 A5 a memory merge moves a chat with its values (QAOG)', () => {
  it("the moved chat still reads its channel. and channel.user. values, and no row names the source memory", async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'channel-x' });
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, userId: admin, key: 'channel-user-x' });
    await merge(true);
    expect((await db.channel.findUniqueOrThrow({ where: { id: chat } })).memoryId).toBe(tgt.id);
    const moved = await db.chatbotValue.findMany({ where: { channelId: chat }, select: { key: true, memoryId: true, value: true }, orderBy: { key: 'asc' } });
    expect(moved).toEqual([
      { key: 'channel-user-x', memoryId: tgt.id, value: { v: 'channel-user-x' } },
      { key: 'channel-x', memoryId: tgt.id, value: { v: 'channel-x' } },
    ]);
    expect(await db.chatbotValue.count({ where: { memoryId: src.id } })).toBe(0);
    // Read back through the store as the chat's own turn reads it: kept with the memory the chat is in now.
    const read = await readChatbotValues(db, { kind: 'turn', turn: {
      appId: app, channelId: chat, keptMemoryId: tgt.id, taskId: null, personId: admin, personAlone: true,
    } });
    expect(JSON.stringify(read)).toContain('channel-x');
    expect(JSON.stringify(read)).toContain('channel-user-x');
  });

  it('the other values kept with the source go with its delete; a value of the App kept nowhere stays', async () => {
    await channelIn(src.id, 'chats:c1');
    await value({ scope: 'APP', memoryId: src.id, userId: admin, key: 'kept-with-source' });
    await value({ scope: 'APP', key: 'kept-nowhere' });
    await value({ scope: 'APP', memoryId: tgt.id, userId: admin, key: 'kept-with-target' });
    await merge(true);
    expect((await db.chatbotValue.findMany({ select: { key: true }, orderBy: { key: 'asc' } })).map((r) => r.key)).toEqual(['kept-nowhere', 'kept-with-target']);
  });

  it('a merge that keeps its source keeps the values kept with it', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    await value({ scope: 'APP', memoryId: src.id, userId: admin, key: 'kept-with-source' });
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'channel-x' });
    await merge(false);
    expect((await rows('kept-with-source')).map((r) => r.memoryId)).toEqual([src.id]);
    expect((await rows('channel-x')).map((r) => r.memoryId)).toEqual([tgt.id]);
  });

  it('a merge that fails halfway changes no value of the chat it could not move', async () => {
    const a = await channelIn(src.id, 'chats:a');
    const b = await channelIn(src.id, 'chats:b', [admin, other]);
    await value({ scope: 'CHANNEL', channelId: a, memoryId: src.id, key: 'a-x' });
    await value({ scope: 'CHANNEL', channelId: b, memoryId: src.id, key: 'b-x' });
    await value({ scope: 'APP', memoryId: src.id, userId: admin, key: 'kept-with-source' });
    await db.node.create({ data: { id: generateId(), memoryId: src.id, loc: 'plain', name: 'plain' } });
    // The target turns private (owner: admin) once the node pages ran: chats:a (only admin) moves, chats:b (also `other`)
    // refuses inside its own transaction, after its subtree was relocated there.
    const transaction = db.$transaction.bind(db);
    let flipped = false;
    vi.spyOn(db, '$transaction').mockImplementation((async (...x: unknown[]) => {
      if (!flipped && (await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })) === 0) {
        flipped = true;
        await db.memory.update({ where: { id: tgt.id }, data: { class: 'private', userId: admin, visibility: null } });
      }
      return (transaction as (...y: unknown[]) => unknown)(...x);
    }) as never);
    expect(await codeOf(merge(true))).toBe('CHANNEL_MEMBERS_NOT_ADMITTED');
    expect(flipped).toBe(true);
    expect((await rows('a-x')).map((r) => r.memoryId)).toEqual([tgt.id]);
    expect((await rows('b-x')).map((r) => r.memoryId)).toEqual([src.id]);
    // The source was not deleted, so its own values stay with it.
    expect((await rows('kept-with-source')).map((r) => r.memoryId)).toEqual([src.id]);
  });

  it("a row of the chat kept with a third memory stays that memory's", async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    const third = await knowledge('third');
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: third.id, key: 'straddle' });
    await merge(true);
    expect((await rows('straddle')).map((r) => r.memoryId)).toEqual([third.id]);
  });

  it.each([
    ['source', 'the source row is later', 'source'],
    ['target', 'the target row is later', 'target'],
    ['tie', 'written at the same instant', 'target'],
  ] as const)('a forged pair of one place in both memories (%s: %s) keeps the %s row; the line says only the memories and the count', async (later, _label, kept) => {
    const chat = await channelIn(src.id, 'chats:c1');
    const fromSource = await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'twice' });
    const fromTarget = await value({ scope: 'CHANNEL', channelId: chat, memoryId: tgt.id, key: 'twice' });
    if (later === 'tie') {
      await db.$executeRaw`UPDATE chatbot_values SET updated_at = TIMESTAMP '2026-12-01 10:00:00' WHERE id IN (${fromSource}, ${fromTarget})`;
    } else {
      const older = later === 'source' ? fromTarget : fromSource;
      await db.$executeRaw`UPDATE chatbot_values SET updated_at = (now() AT TIME ZONE 'UTC') - interval '1 day' WHERE id = ${older}`;
    }
    const warned = vi.spyOn(log, 'warn');
    try {
      await merge(true);
      expect(await rows('twice')).toEqual([{ id: kept === 'source' ? fromSource : fromTarget, memoryId: tgt.id, channelId: chat }]);
      const lines = warned.mock.calls.filter(([fields]) => (fields as { event?: string })?.event === 'chatbot_values.move_twins_settled');
      expect(lines.map(([fields]) => fields)).toEqual([{ event: 'chatbot_values.move_twins_settled', fromMemoryId: src.id, toMemoryId: tgt.id, settled: 1 }]);
    } finally {
      warned.mockRestore();
    }
  });

  it('a move keeps each value as written: its write time and its writer', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    const id = await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'channel-x' });
    await db.$executeRaw`UPDATE chatbot_values SET updated_at = TIMESTAMP '2026-12-01 10:00:00' WHERE id = ${id}`;
    const before = await db.chatbotValue.findUniqueOrThrow({ where: { id } });
    await merge(true);
    const after = await db.chatbotValue.findUniqueOrThrow({ where: { id } });
    expect({ ...after, memoryId: before.memoryId }).toEqual(before);
  });

  it.each([
    ['an App-class source', 'UNSUPPORTED_MEMORY_CLASS'],
    ['an encrypted source', 'ENCRYPTED_MEMORY_MERGE_UNSUPPORTED'],
  ] as const)('%s is refused as before, and no value moves', async (kind, code) => {
    const chat = await channelIn(src.id, 'chats:c1');
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'channel-x' });
    if (kind === 'an App-class source') await db.$executeRaw`UPDATE memories SET class = 'app', app_id = ${app}, visibility = NULL WHERE id = ${src.id}`;
    else await db.memory.update({ where: { id: src.id }, data: { isEncrypted: true } });
    expect(await codeOf(merge(true))).toBe(code);
    expect((await rows('channel-x')).map((r) => r.memoryId)).toEqual([src.id]);
  });
});

// #9958 F3 and F4 (the A5 SECURITY seat, P3): the two guards of the move that no merge path exercises on its own.
describe('#9958 the value move\'s own guards (moveChatbotValuesOfChat)', () => {
  it('F3: a move onto the memory the chat is already in changes nothing (without the guard every row is its own twin)', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'channel-x' });
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, userId: admin, key: 'channel-user-x' });
    const out = await db.$transaction((tx) => moveChatbotValuesOfChat(tx, { channelId: chat, fromMemoryId: src.id, toMemoryId: src.id }));
    expect(out).toEqual({ moved: 0 });
    expect((await db.chatbotValue.findMany({ where: { channelId: chat }, select: { key: true, memoryId: true }, orderBy: { key: 'asc' } })))
      .toEqual([{ key: 'channel-user-x', memoryId: src.id }, { key: 'channel-x', memoryId: src.id }]);
  });

  it('F4: the move locks every row it judges, one kept with the target it never writes included: a writer holding that row stops it', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'channel-x' });
    // Kept with the target at another place: the move reads it to find twins and never writes it, so only the lock on the rows
    // it judged (`FOR UPDATE OF v`) can make it wait for a writer holding it.
    const judged = await value({ scope: 'CHANNEL', channelId: chat, memoryId: tgt.id, key: 'channel-y' });
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let ready!: () => void;
    const isReady = new Promise<void>((r) => { ready = r; });
    const held = db.$transaction(async (tx) => {
      try { await tx.$queryRaw`SELECT id FROM chatbot_values WHERE id = ${judged} FOR UPDATE`; ready(); await released; } finally { release(); }
    }, { timeout: 30_000, maxWait: 10_000 });
    held.catch(() => undefined);
    await isReady;
    try {
      const moving = db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
        return moveChatbotValuesOfChat(tx, { channelId: chat, fromMemoryId: src.id, toMemoryId: tgt.id });
      });
      await expect(moving).rejects.toThrow(/lock timeout|55P03/i);
    } finally { release(); await held; }
    expect((await rows('channel-x')).map((r) => r.memoryId)).toEqual([src.id]);
  });
});
