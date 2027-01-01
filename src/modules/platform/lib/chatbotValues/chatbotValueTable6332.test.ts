/**
 * amalit-server#6332 Slice A (A1): the `chatbot_values` table's own rules, on a real database. The place rules, the key
 * charset (cor:urn:010:01 without the dot, never `user`), the shapes, the share setting, the writer, where a value may be
 * encrypted, one value per place (NULLS NOT DISTINCT), the #1162 Worker fence, and the migration shipping the invariants
 * file verbatim (expand-only).
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb, createDbNode } from '../../../../shared/test/helpers.js';

const prismaDir = new URL('../../../../../prisma/', import.meta.url);
const invariants = readFileSync(new URL('chatbot-value-invariants.sql', prismaDir), 'utf8');
const migration = readFileSync(new URL('migrations/20261229150000_chatbot_values/migration.sql', prismaDir), 'utf8');

let appId = '';
let memoryId = '';
let channelId = '';
let userId = '';

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'cvt6332', urn: `cvt6332-${Date.now()}.com` } });
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'cvt', urn: `${org.urn}:cvt` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:m`, name: 'm', class: 'knowledge' } })).id;
  const root = await createDbNode(db, { loc: 'chats:c1', memoryId, name: 'c1', content: 'x' });
  channelId = (await db.channel.create({ data: { id: generateId(), memoryId, loc: 'chats:c1', name: 'c1', kind: 'AGENT_CHAT', chatRootNodeId: root.id } })).id;
  userId = (await db.user.create({ data: { id: generateId(), handle: 'cvt-ana' } })).id;
});

let n = 0;
const row = (over: Partial<Prisma.ChatbotValueUncheckedCreateInput> = {}) =>
  db.chatbotValue.create({ data: { appId, scope: 'APP', key: `k${++n}`, value: { v: 1 }, writtenByKind: 'AGENT', ...over } });

/** The database's refusal text (Prisma wraps the constraint name in it). */
async function refused(run: () => Promise<unknown>): Promise<string> {
  try { await run(); } catch (e) { return String((e as { message?: string }).message ?? e); }
  throw new Error('expected the database to refuse');
}

describe('#6332 A1 the migration', () => {
  it('ships the invariants file verbatim and only adds (expand-only)', () => {
    expect(migration).toContain(invariants);
    expect(migration).not.toMatch(/\b(DROP\s+(TABLE|COLUMN|TYPE|INDEX)|ALTER\s+TABLE\s+"?(?!chatbot_values)\w+"?\s+(DROP|ALTER))/i);
    // A pasted `prisma migrate diff` banner breaks `migrate deploy` (findings:new-table-pins-that-fail-only-in-ci).
    expect(migration).not.toMatch(/[\u2500-\u257f]/);
  });
});

describe('#6332 A1 the place rules', () => {
  it('APP: no task or chat; kept with a memory only for a value about a person', async () => {
    expect(await refused(() => row({ scope: 'APP', channelId }))).toContain('chk_chatbot_value_place');
    expect(await refused(() => row({ scope: 'APP', taskId: 't' }))).toContain('chk_chatbot_value_place');
    expect(await refused(() => row({ scope: 'APP', memoryId }))).toContain('chk_chatbot_value_place');
    await expect(row({ scope: 'APP', memoryId, userId, shared: false })).resolves.toBeTruthy();
  });

  it('TASK: a task, no chat, never kept with a memory', async () => {
    expect(await refused(() => row({ scope: 'TASK' }))).toContain('chk_chatbot_value_place');
    expect(await refused(() => row({ scope: 'TASK', taskId: 't', memoryId }))).toContain('chk_chatbot_value_place');
    expect(await refused(() => row({ scope: 'TASK', taskId: 't', channelId }))).toContain('chk_chatbot_value_place');
    await expect(row({ scope: 'TASK', taskId: 't' })).resolves.toBeTruthy();
  });

  it('CHANNEL: a chat, no task', async () => {
    expect(await refused(() => row({ scope: 'CHANNEL' }))).toContain('chk_chatbot_value_place');
    expect(await refused(() => row({ scope: 'CHANNEL', channelId, taskId: 't' }))).toContain('chk_chatbot_value_place');
    await expect(row({ scope: 'CHANNEL', channelId })).resolves.toBeTruthy();
    await expect(row({ scope: 'CHANNEL', channelId, memoryId })).resolves.toBeTruthy();
  });
});

describe('#6332 A1 keys, shapes, share setting, writer, encryption', () => {
  it('a key obeys the slug rules without the dot, and is never `user` in any case', async () => {
    for (const key of ['a.b', '-a', 'a-', '', 'x'.repeat(65), 'a b', 'user', 'USER', 'User']) {
      expect(await refused(() => row({ key }))).toContain('chk_chatbot_value_key');
    }
    for (const key of ['a', 'age', 'goal_2', 'first-name', 'x'.repeat(64), 'users']) {
      await expect(row({ key, scope: 'TASK', taskId: `t-${key}` })).resolves.toBeTruthy();
    }
  });

  it('an item key obeys the same rule; only a list item has one; only a log has a sequence counter', async () => {
    expect(await refused(() => row({ shape: 'LIST_ITEM', itemKey: 'a.b' }))).toContain('chk_chatbot_value_item_key');
    expect(await refused(() => row({ shape: 'LIST_ITEM' }))).toContain('chk_chatbot_value_shape');
    expect(await refused(() => row({ shape: 'SINGLE', itemKey: 'i1' }))).toContain('chk_chatbot_value_shape');
    expect(await refused(() => row({ shape: 'LOG' }))).toContain('chk_chatbot_value_shape');
    expect(await refused(() => row({ shape: 'SINGLE', logNextSeq: 1 }))).toContain('chk_chatbot_value_shape');
    expect(await refused(() => row({ shape: 'LOG', logNextSeq: 0 }))).toContain('chk_chatbot_value_shape');
    await expect(row({ shape: 'LOG', logNextSeq: 1 })).resolves.toBeTruthy();
    await expect(row({ shape: 'LIST_ITEM', itemKey: 'i1' })).resolves.toBeTruthy();
  });

  it('only a value about a person has a share setting, and it always has one', async () => {
    expect(await refused(() => row({ shared: true }))).toContain('chk_chatbot_value_shared');
    expect(await refused(() => row({ userId }))).toContain('chk_chatbot_value_shared');
  });

  it('the App\'s key names no Agent or Worker', async () => {
    expect(await refused(() => row({ writtenByKind: 'APP_KEY', writtenByAgentId: 'a' }))).toContain('chk_chatbot_value_writer');
    expect(await refused(() => row({ writtenByKind: 'APP_KEY', writtenByWorkerId: 'w' }))).toContain('chk_chatbot_value_writer');
  });

  it('only a value kept with a memory may be encrypted', async () => {
    expect(await refused(() => row({ isEncrypted: true }))).toContain('chk_chatbot_value_encrypted');
    await expect(row({ isEncrypted: true, memoryId, userId, shared: false })).resolves.toBeTruthy();
  });
});

describe('#6332 A1 one value per place', () => {
  it('the unique index is NULLS NOT DISTINCT', async () => {
    const [ix] = await db.$queryRaw<{ def: string }[]>`SELECT pg_get_indexdef('uq_chatbot_values_place'::regclass) AS def`;
    expect(ix.def).toContain('NULLS NOT DISTINCT');
  });

  it('a second row at the same place and key is refused, NULL columns counting as the same place', async () => {
    await row({ key: 'dup', scope: 'CHANNEL', channelId });
    expect(await refused(() => row({ key: 'dup', scope: 'CHANNEL', channelId }))).toContain('Unique constraint failed on the fields: (`app_id`,`scope`,`task_id`,`channel_id`,`memory_id`,`user_id`,`key`,`item_key`)');
    // Another person, another chat or another item is another place.
    await expect(row({ key: 'dup', scope: 'CHANNEL', channelId, userId, shared: false })).resolves.toBeTruthy();
    await expect(row({ key: 'dup', scope: 'APP' })).resolves.toBeTruthy();
  });
});

describe('#6332 A1 the #1162 Worker fence', () => {
  it('the writer\'s Worker column is under the fence trigger', async () => {
    const t = await db.$queryRaw<{ tgname: string; def: string }[]>`
      SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'chatbot_values'::regclass AND NOT tgisinternal`;
    expect(t.map((x) => x.tgname)).toContain('worker_reference_fence_1162');
    expect(t.find((x) => x.tgname === 'worker_reference_fence_1162')?.def).toContain('w:$.written_by_worker_id');
  });
});
