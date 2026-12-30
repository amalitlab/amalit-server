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
import { redirectLogOutput } from '../../../../shared/lib/log/index.js';
import { cleanDb, createDbNode } from '../../../../shared/test/helpers.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { mergeUsers } from '../../../auth/test/mergeConsent.js';
import { waitForLockWaitersOfType } from '../../../../shared/test/lockWait.js';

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

/**
 * A value about `userId`, written at `at` (set by SQL: Prisma's @updatedAt would stamp now). The time is bound as an
 * ISO string cast to `timestamp`: a bound Date is `timestamptz` and would shift through a non-UTC session TimeZone
 * into this naive-UTC column (findings:raw-date-params-skew-through-session-tz; train 400 ran under Europe/Berlin).
 */
async function value(userId: string, at: Date, over: Partial<Prisma.ChatbotValueUncheckedCreateInput> = {}) {
  const row = await db.chatbotValue.create({ data: {
    appId, scope: 'APP', userId, shared: false, key: 'weight', value: { v: userId === source ? 'from-source' : 'from-target' },
    writtenByKind: 'AGENT', ...over,
  } });
  await db.$executeRaw`UPDATE chatbot_values SET updated_at = ${at.toISOString()}::timestamp(3) WHERE id = ${row.id}`;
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

/**
 * findings:serializable-advisory-wait-keeps-old-snapshot: the merge's snapshot predates its wait at the anchors, so a value
 * written about either account while it waited is invisible to it unless the freshness check re-runs the merge.
 */
describe('#6332 B a value written while the merge waits at an account anchor', () => {
  async function writeWhileMergeWaits(holder: () => string, write: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const ready = new Promise<void>((r) => { locked = r; });
    const held = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: holder() }], 'shared');
      await write(tx);
      locked();
      await gate;
    }, { timeout: 30_000 });
    await ready;
    const merging = merge();
    try { await waitForLockWaitersOfType(db, 'advisory', 1); } finally { release(); await held; }
    await merging;
  }

  it('a value about the merged account written during the wait moves too', async () => {
    await writeWhileMergeWaits(() => source, (tx) => tx.chatbotValue.create({ data: {
      appId, scope: 'APP', userId: source, shared: false, key: 'late', value: { v: 'late' }, writtenByKind: 'AGENT',
    } }));
    expect(await namingSource()).toBe(0);
    expect(await db.chatbotValue.count({ where: { userId: target, key: 'late' } })).toBe(1);
  });

  it('a survivor value written during the wait in the same place is settled, not a broken merge', async () => {
    const s = await value(source, T0);
    await writeWhileMergeWaits(() => target, (tx) => tx.chatbotValue.create({ data: {
      appId, scope: 'APP', userId: target, shared: false, key: 'weight', value: { v: 'late-target' }, writtenByKind: 'AGENT',
    } }));
    expect(await namingSource()).toBe(0);
    expect(await get(s)).toBeNull();
    const rows = await db.chatbotValue.findMany({ where: { userId: target, key: 'weight' } });
    expect(rows.map((r) => r.value)).toEqual([{ v: 'late-target' }]);
  });
});

/**
 * Q2 as re-ruled on #6332 (Xenophon, 2026-12-29 19:35Z, after Victor's check 8197438717): the same shape with another share
 * setting keeps every value the decided rule keeps; a list or log that mixes settings becomes not shared.
 */
describe('#6332 B Q2 the same name with another share setting', () => {
  it.each([['the source', true, false], ['the survivor', false, true]])('a single value keeps the later write and its own setting (shared on %s)', async (_, sShared, tShared) => {
    const s = await value(source, T1, { shared: sShared });
    const t = await value(target, T0, { shared: tShared });
    await merge();
    expect(await get(t)).toBeNull();
    expect((await get(s))?.shared).toBe(sShared);
    expect((await get(s))?.userId).toBe(target);
  });

  it.each([['the source', true, false], ['the survivor', false, true]])('a list keeps every item, the newer for one key, and becomes not shared (shared on %s)', async (_, sShared, tShared) => {
    const item = (who: string, when: Date, itemKey: string, shared: boolean) => value(who, when, { key: 'goals', shape: 'LIST_ITEM', itemKey, shared });
    const sOnly = await item(source, T0, 'g1', sShared);
    const sNewer = await item(source, T1, 'g2', sShared);
    const tOlder = await item(target, T0, 'g2', tShared);
    const tOnly = await item(target, T0, 'g3', tShared);
    await merge();
    expect(await get(tOlder)).toBeNull();
    const rows = await db.chatbotValue.findMany({ where: { key: 'goals' }, orderBy: { itemKey: 'asc' } });
    expect(rows.map((r) => [r.id, r.userId, r.shared])).toEqual([[sOnly, target, false], [sNewer, target, false], [tOnly, target, false]]);
  });

  it.each([['the source', true, false], ['the survivor', false, true]])('a log appends every entry and becomes not shared (shared on %s)', async (_, sShared, tShared) => {
    await log(source, [{ seq: 1, at: at(1), value: 1 }], 2, { shared: sShared });
    const t = await log(target, [{ seq: 1, at: at(2), value: 2 }], 2, { shared: tShared });
    await merge();
    const row = await get(t);
    expect(row?.shared).toBe(false);
    expect((row?.value as { entries: unknown[] }).entries).toHaveLength(2);
  });

  it('a list or log with one setting on both accounts keeps it', async () => {
    await value(source, T0, { key: 'goals', shape: 'LIST_ITEM', itemKey: 'g1', shared: true });
    await value(target, T0, { key: 'goals', shape: 'LIST_ITEM', itemKey: 'g2', shared: true });
    await merge();
    expect((await db.chatbotValue.findMany({ where: { key: 'goals' } })).map((r) => r.shared)).toEqual([true, true]);
  });
});

/**
 * Holger's QAOV, answered A (2026-12-29; Xenophon's ruling on #6332): two shapes under one name keep the shape written last,
 * judged by each side's latest write under that name (a tie keeps the survivor's); the other side's values under that name are
 * deleted, and the merge reports only how many.
 */
describe('#6332 B QAOV two shapes under one name: the shape written last stays', () => {
  const shaped = (shape: string, itemKey = 'secretitem') => (shape === 'LIST_ITEM' ? { shape: 'LIST_ITEM' as const, itemKey }
    : shape === 'LOG' ? { shape: 'LOG' as const, logNextSeq: 2, value: { entries: [{ seq: 1, at: at(1), value: 'secretvalue' }] } } : {});
  const shapes = [['SINGLE', 'LIST_ITEM'], ['LIST_ITEM', 'SINGLE'], ['LOG', 'SINGLE'], ['LIST_ITEM', 'LOG']] as const;

  it.each(shapes)('%s on the source written later than %s on the survivor: the source side stays, the survivor side goes', async (sShape, tShape) => {
    const s = await value(source, T1, { key: 'secretkey', ...shaped(sShape) });
    const t = await value(target, T0, { key: 'secretkey', ...shaped(tShape) });
    await merge();
    expect(await get(t)).toBeNull();
    expect((await get(s))?.userId).toBe(target);
    expect((await get(s))?.shape).toBe(sShape);
    expect(await namingSource()).toBe(0);
  });

  it.each(shapes)('%s on the source written earlier than %s on the survivor: the survivor side stays, the source side goes', async (sShape, tShape) => {
    const s = await value(source, T0, { key: 'secretkey', ...shaped(sShape) });
    const t = await value(target, T1, { key: 'secretkey', ...shaped(tShape) });
    await merge();
    expect(await get(s)).toBeNull();
    expect((await get(t))?.shape).toBe(tShape);
    expect(await namingSource()).toBe(0);
  });

  it('a tie keeps the survivor side', async () => {
    const s = await value(source, T0, { key: 'secretkey' });
    const t = await value(target, T0, { key: 'secretkey', ...shaped('LIST_ITEM') });
    await merge();
    expect(await get(s)).toBeNull();
    expect((await get(t))?.userId).toBe(target);
  });

  it('a list side is judged by its latest item: one newer item keeps every item, older ones too, and they keep their setting', async () => {
    const T2 = new Date('2026-12-03T10:00:00.000Z');
    const items = [await value(source, T0, { key: 'goals', ...shaped('LIST_ITEM', 'g1'), shared: true }),
      await value(source, T2, { key: 'goals', ...shaped('LIST_ITEM', 'g2'), shared: true })];
    const t = await value(target, T1, { key: 'goals', shared: false });
    await merge();
    expect(await get(t)).toBeNull();
    for (const id of items) expect(await get(id)).toMatchObject({ userId: target, shared: true });
  });

  it('only the clashing name is settled: another name of either account is untouched, and the report is a count only', async () => {
    // #9545 p3 (7): the report goes through the shared logger (the line's own fields are pinned in chatbotValueMergeGuards9545).
    const logs: string[] = [];
    const undo = redirectLogOutput((line) => { logs.push(line); }, 'info');
    try {
      await value(source, T1, { key: 'secretkey' });
      await value(target, T0, { key: 'secretkey', ...shaped('LIST_ITEM', 'a1') });
      await value(target, T0, { key: 'secretkey', ...shaped('LIST_ITEM', 'a2') });
      const other = await value(target, T1, { key: 'weight' });
      const otherSource = await value(source, T0, { key: 'height' });
      await merge();
      expect((await get(other))?.value).toEqual({ v: 'from-target' });
      expect((await get(otherSource))?.userId).toBe(target);
      expect(await db.chatbotValue.count({ where: { key: 'secretkey' } })).toBe(1);
    } finally {
      undo();
    }
    const report = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'merge.chatbot_values_shape_settled');
    expect(report.map((l) => l.deleted)).toEqual([2]);
  });
});

const at = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
async function log(who: string, entries: Array<{ seq: number; at: string; value: unknown }>, logNextSeq: number, over: Partial<Prisma.ChatbotValueUncheckedCreateInput> = {}) {
  return value(who, T0, { key: 'weightlog', shape: 'LOG', logNextSeq, value: { entries } as Prisma.InputJsonValue, ...over });
}

describe('#6332 B a log: the source\'s entries follow the survivor\'s with new numbers', () => {
  it('appends in the source\'s own order, renumbered from the survivor\'s next number, each keeping its time', async () => {
    const s = await log(source, [{ seq: 1, at: at(1), value: 70 }, { seq: 4, at: at(4), value: 71 }], 6);
    const t = await log(target, [{ seq: 2, at: at(2), value: 80 }, { seq: 3, at: at(9), value: 81 }], 7);
    await merge();
    expect(await get(s)).toBeNull();
    const row = await get(t);
    expect(row?.value).toEqual({ entries: [
      { seq: 2, at: at(2), value: 80 }, { seq: 3, at: at(9), value: 81 },
      { seq: 7, at: at(1), value: 70 }, { seq: 8, at: at(4), value: 71 },
    ] });
    expect(row?.logNextSeq).toBe(9);
    expect(row?.updatedAt.toISOString()).toBe(T0.toISOString());
    expect(await namingSource()).toBe(0);
  });

  it('a log only the source has moves as it is', async () => {
    const s = await log(source, [{ seq: 3, at: at(3), value: 1 }], 5);
    await merge();
    expect((await get(s))?.userId).toBe(target);
    expect((await get(s))?.value).toEqual({ entries: [{ seq: 3, at: at(3), value: 1 }] });
    expect((await get(s))?.logNextSeq).toBe(5);
  });

  it('Q3: a merged log past 16 KiB and past any length is kept whole, in order, nothing cut', async () => {
    const big = 'x'.repeat(100);
    const mine = Array.from({ length: 300 }, (_, i) => ({ seq: i + 1, at: at(i % 59), value: `${big}${i}` }));
    const theirs = Array.from({ length: 300 }, (_, i) => ({ seq: i + 1, at: at(i % 59), value: `t${i}` }));
    await log(source, mine, 301);
    const t = await log(target, theirs, 301);
    await merge();
    const entries = ((await get(t))?.value as { entries: Array<{ seq: number; value: string }> }).entries;
    expect(entries).toHaveLength(600);
    expect(JSON.stringify(entries).length).toBeGreaterThan(16 * 1024);
    expect(entries.slice(300).map((e) => e.value)).toEqual(mine.map((e) => e.value));
    expect(entries.map((e) => e.seq)).toEqual([...theirs.map((e) => e.seq), ...Array.from({ length: 300 }, (_, i) => 301 + i)]);
  });

  it('Q3: two lists past any length keep every item', async () => {
    for (let i = 0; i < 150; i++) await value(source, T0, { key: 'goals', shape: 'LIST_ITEM', itemKey: `s${i}` });
    for (let i = 0; i < 150; i++) await value(target, T0, { key: 'goals', shape: 'LIST_ITEM', itemKey: `t${i}` });
    await merge();
    expect(await db.chatbotValue.count({ where: { userId: target, key: 'goals' } })).toBe(300);
  });

  it('two encrypted logs in one place refuse the merge, naming no key or value (#6909 replaces this)', async () => {
    const s = await log(source, [{ seq: 1, at: at(1), value: 1 }], 2, { memoryId, isEncrypted: true, key: 'sealedkey' });
    await log(target, [{ seq: 1, at: at(1), value: 2 }], 2, { memoryId, isEncrypted: true, key: 'sealedkey' });
    const error = await merge().then(() => null, (e: Error) => e);
    expect(error?.name).toBe('ChatbotValueMergeRefused');
    expect(error?.message).not.toMatch(/sealedkey|weightlog|\{|01[0-9a-f]{20}/);
    expect((await get(s))?.userId).toBe(source);
    expect((await db.user.findUnique({ where: { id: source } }))?.deletedAt).toBeNull();
  });
});

describe('#6332 B the place is the whole place: a name in a place that differs in one component is another value', () => {
  // SECURITY P2-1 on #9427: `nameOf` decides which values are paired, and so which is deleted. Each case differs from the
  // survivor's place in exactly one component; both values must stay and move. `scope` cannot differ alone: the place CHECK
  // ties it to task_id and channel_id (APP has neither, TASK a task, CHANNEL a channel), so these cases cover it too.
  const otherChannel = async () => {
    const root = await createDbNode(db, { loc: 'chats:c2', memoryId, name: 'c2', content: 'x' });
    return (await db.channel.create({ data: { id: generateId(), memoryId, loc: 'chats:c2', name: 'c2', kind: 'AGENT_CHAT', chatRootNodeId: root.id } })).id;
  };
  const cases: Array<[string, () => Promise<[Partial<Prisma.ChatbotValueUncheckedCreateInput>, Partial<Prisma.ChatbotValueUncheckedCreateInput>]>]> = [
    ['the App', async () => [{ appId }, { appId: otherAppId }]],
    ['the memory', async () => [{}, { memoryId }]],
    ['the task', async () => [{ scope: 'TASK', taskId: 'task-1' }, { scope: 'TASK', taskId: 'task-2' }]],
    ['the Channel', async () => [{ scope: 'CHANNEL', channelId }, { scope: 'CHANNEL', channelId: await otherChannel() }]],
  ];
  for (const [component, places] of cases) {
    it(`another ${component.slice(4)}: both values stay, both now about the survivor`, async () => {
      const [theirs, mine] = await places();
      // Either one would be the loser if the two were paired: the survivor's is older here, the source's in the list case.
      const t = await value(target, T0, theirs);
      const s = await value(source, T1, mine);
      const ti = await value(target, T1, { ...theirs, key: 'goals', shape: 'LIST_ITEM', itemKey: 'g1' });
      const si = await value(source, T0, { ...mine, key: 'goals', shape: 'LIST_ITEM', itemKey: 'g1' });
      await merge();
      expect(await namingSource()).toBe(0);
      for (const [id, v] of [[t, 'from-target'], [s, 'from-source'], [ti, 'from-target'], [si, 'from-source']] as const) {
        expect((await get(id))?.userId).toBe(target);
        expect((await get(id))?.value).toEqual({ v });
      }
    });
  }
});
