/**
 * amalit-server#6332 Slice B (item 14, acceptance 16; hrn:node:hadronmemory.com:specs:cor:cht:010:02, "Cloning and merging"):
 * when one account is merged into another, every value about the first becomes a value about the second, through the real
 * `mergeUsers`. Same name in the same place: a single value keeps the later write, an item with the same key keeps the
 * newer; afterwards no row names the merged account; a failing move aborts the whole merge.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb, createDbNode } from '../../../../shared/test/helpers.js';
import { mergeUsers } from '../../../auth/test/mergeConsent.js';

let appId = '';
let otherAppId = '';
let memoryId = '';
let channelId = '';
let source = '';
let target = '';
let third = '';

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'cvm6332', urn: `cvm6332-${Date.now()}.com` } });
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'cvm', urn: `${org.urn}:cvm` } })).id;
  otherAppId = (await db.app.create({ data: { organizationId: org.id, name: 'cvm2', urn: `${org.urn}:cvm2` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:m`, name: 'm', class: 'knowledge' } })).id;
  const root = await createDbNode(db, { loc: 'chats:c1', memoryId, name: 'c1', content: 'x' });
  channelId = (await db.channel.create({ data: { id: generateId(), memoryId, loc: 'chats:c1', name: 'c1', kind: 'AGENT_CHAT', chatRootNodeId: root.id } })).id;
  source = (await db.user.create({ data: { id: generateId(), handle: `cvm-src-${generateId().slice(0, 8)}` } })).id;
  target = (await db.user.create({ data: { id: generateId(), handle: `cvm-tgt-${generateId().slice(0, 8)}` } })).id;
  third = (await db.user.create({ data: { id: generateId(), handle: `cvm-3rd-${generateId().slice(0, 8)}` } })).id;
});

const T0 = new Date('2026-12-01T10:00:00.000Z');
const T1 = new Date('2026-12-02T10:00:00.000Z');

/** A value about `userId`, written at `at` (set by SQL: Prisma's @updatedAt would stamp now). */
async function value(userId: string, at: Date, over: Partial<Prisma.ChatbotValueUncheckedCreateInput> = {}) {
  const row = await db.chatbotValue.create({ data: {
    appId, scope: 'APP', userId, shared: false, key: 'weight', value: { v: userId === source ? 'from-source' : 'from-target' },
    writtenByKind: 'AGENT', ...over,
  } });
  await db.$executeRaw`UPDATE chatbot_values SET updated_at = ${at} WHERE id = ${row.id}`;
  return row.id;
}

const merge = () => mergeUsers(db, { sourceUserId: source, targetUserId: target });
const namingSource = () => db.chatbotValue.count({ where: { userId: source } });
const get = (id: string) => db.chatbotValue.findUnique({ where: { id } });

describe('#6332 B every value about the merged account moves to the survivor', () => {
  it('moves a value in each place, keeping what it says and when it was written; no row names the merged account', async () => {
    const ids = [
      await value(source, T0),
      await value(source, T0, { scope: 'TASK', taskId: 'task-1' }),
      await value(source, T0, { scope: 'CHANNEL', channelId }),
      await value(source, T0, { memoryId, shared: false }),
      await value(source, T0, { appId: otherAppId, shared: true }),
      await value(source, T0, { key: 'goals', shape: 'LIST_ITEM', itemKey: 'g1' }),
    ];
    await merge();
    expect(await namingSource()).toBe(0);
    for (const id of ids) {
      const row = await get(id);
      expect(row?.userId).toBe(target);
      expect(row?.value).toEqual({ v: 'from-source' });
      // The move is not a write: the later-write rule compares real write times.
      expect(row?.updatedAt.toISOString()).toBe(T0.toISOString());
    }
    expect((await get(ids[3]))?.memoryId).toBe(memoryId);
  });

  it('leaves values about another person, and values about no one, exactly as they were', async () => {
    const thirds = await value(third, T0);
    const nobody = await db.chatbotValue.create({ data: { appId, scope: 'APP', key: 'motto', value: { v: 'x' }, writtenByKind: 'AGENT' } });
    await value(source, T0, { key: 'other' });
    await merge();
    expect((await get(thirds))?.userId).toBe(third);
    expect((await get(thirds))?.value).toEqual({ v: 'from-target' });
    expect((await get(nobody.id))?.userId).toBeNull();
  });
});

describe('#6332 B same name in the same place: a single value keeps the later write', () => {
  it('the source wrote later: the source value stays, now about the survivor', async () => {
    const s = await value(source, T1);
    const t = await value(target, T0);
    await merge();
    expect(await namingSource()).toBe(0);
    expect(await get(t)).toBeNull();
    expect((await get(s))?.userId).toBe(target);
    expect((await get(s))?.value).toEqual({ v: 'from-source' });
  });

  it('the survivor wrote later: the survivor value stays and the source value is gone', async () => {
    const s = await value(source, T0, { shared: true });
    const t = await value(target, T1);
    await merge();
    expect(await namingSource()).toBe(0);
    expect(await get(s)).toBeNull();
    expect((await get(t))?.value).toEqual({ v: 'from-target' });
    expect((await get(t))?.shared).toBe(false);
  });

  it('a tie keeps the survivor value', async () => {
    const s = await value(source, T0);
    const t = await value(target, T0);
    await merge();
    expect(await get(s)).toBeNull();
    expect((await get(t))?.value).toEqual({ v: 'from-target' });
  });

  it('the later write carries its own share setting', async () => {
    await value(source, T1, { shared: true });
    await value(target, T0, { shared: false });
    await merge();
    const rows = await db.chatbotValue.findMany({ where: { userId: target, key: 'weight' } });
    expect(rows).toHaveLength(1);
    expect(rows[0].shared).toBe(true);
  });

  it('the same name in a different place is not the same value: both stay', async () => {
    const s = await value(source, T0, { scope: 'CHANNEL', channelId });
    const t = await value(target, T1);
    await merge();
    expect((await get(s))?.userId).toBe(target);
    expect((await get(t))?.userId).toBe(target);
  });
});

describe('#6332 B a list: an item with the same key keeps the newer, other items all stay', () => {
  const item = (who: string, at: Date, itemKey: string) => value(who, at, { key: 'goals', shape: 'LIST_ITEM', itemKey });

  it('the source item is newer: it stays', async () => {
    const s = await item(source, T1, 'g1');
    const t = await item(target, T0, 'g1');
    await merge();
    expect(await get(t)).toBeNull();
    expect((await get(s))?.userId).toBe(target);
  });

  it('the survivor item is newer: it stays', async () => {
    const s = await item(source, T0, 'g1');
    const t = await item(target, T1, 'g1');
    await merge();
    expect(await get(s)).toBeNull();
    expect((await get(t))?.value).toEqual({ v: 'from-target' });
  });

  it('items with different keys are all kept', async () => {
    const s = await item(source, T0, 'g1');
    const t = await item(target, T1, 'g2');
    await merge();
    expect((await get(s))?.userId).toBe(target);
    expect((await get(t))?.userId).toBe(target);
    expect(await namingSource()).toBe(0);
  });
});

describe('#6332 B a failing move aborts the whole merge', () => {
  afterEach(async () => {
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS cvm6332_refuse_move ON chatbot_values');
    await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS cvm6332_refuse_move()');
  });

  it('a refused move leaves the source account live, unmerged, and every value where it was', async () => {
    const s = await value(source, T0);
    // A database refusal of exactly the move, so the test reaches the real merge path without mocking platform's code.
    await db.$executeRawUnsafe(`CREATE FUNCTION cvm6332_refuse_move() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'cvm6332 move refused'; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER cvm6332_refuse_move BEFORE UPDATE OF user_id ON chatbot_values
      FOR EACH ROW WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id) EXECUTE FUNCTION cvm6332_refuse_move()`);
    await expect(merge()).rejects.toThrow(/cvm6332 move refused/);
    expect((await db.user.findUnique({ where: { id: source } }))?.deletedAt).toBeNull();
    expect(await db.userMerge.count({ where: { sourceUserId: source } })).toBe(0);
    expect((await get(s))?.userId).toBe(source);
  });
});
