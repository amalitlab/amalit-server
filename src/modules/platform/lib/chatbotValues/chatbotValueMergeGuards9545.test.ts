/**
 * amalit-server#9545 (follow-up of #9427, #6332 Slice B; hrn:node:hadronmemory.com:specs:cor:cht:010:02, "Cloning and
 * merging"): the guards around the chatbot-value merge's deletions, through the real `mergeUsers`.
 * - p2 (1): the two-shape settle pairs names by the whole place, never by key alone.
 * - p2 (2), Xenophon's ruling on #9545: a name with more than one shape inside ONE account refuses the merge with a coded
 *   error and changes nothing; the merge never decides a clash from a side's first row.
 * - p3: coded refusals naming no key, value or row id; every log read before the first write; a one-side encrypted log
 *   refuses; the settle report goes through the shared logger, a count only; equal output on a large fixture.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GraphQLError } from 'graphql';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { redirectLogOutput } from '../../../../shared/lib/log/index.js';
import { cleanDb, createDbNode } from '../../../../shared/test/helpers.js';
import { waitForLockWaitersOfType } from '../../../../shared/test/lockWait.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { mergeUsers } from '../../../auth/test/mergeConsent.js';

let appId = '';
let otherAppId = '';
let memoryId = '';
let channelId = '';
let otherChannelId = '';
let source = '';
let target = '';

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'cvg9545', urn: `cvg9545-${Date.now()}.com` } });
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'cvg', urn: `${org.urn}:cvg` } })).id;
  otherAppId = (await db.app.create({ data: { organizationId: org.id, name: 'cvg2', urn: `${org.urn}:cvg2` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:m`, name: 'm', class: 'knowledge' } })).id;
  const channel = async (loc: string) => {
    const root = await createDbNode(db, { loc, memoryId, name: loc, content: 'x' });
    return (await db.channel.create({ data: { id: generateId(), memoryId, loc, name: loc, kind: 'AGENT_CHAT', chatRootNodeId: root.id } })).id;
  };
  channelId = await channel('chats:c1');
  otherChannelId = await channel('chats:c2');
  source = (await db.user.create({ data: { id: generateId(), handle: `cvg-src-${generateId().slice(0, 8)}` } })).id;
  target = (await db.user.create({ data: { id: generateId(), handle: `cvg-tgt-${generateId().slice(0, 8)}` } })).id;
});

const T0 = new Date('2026-12-01T10:00:00.000Z');
const T1 = new Date('2026-12-02T10:00:00.000Z');
const T2 = new Date('2026-12-03T10:00:00.000Z');
const at = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();

type Over = Partial<Prisma.ChatbotValueUncheckedCreateInput>;

/** A value about `userId` written at `when` (set by SQL as a naive UTC string; findings:raw-date-params-skew-through-session-tz). */
async function value(userId: string, when: Date, over: Over = {}) {
  const row = await db.chatbotValue.create({ data: {
    appId, scope: 'APP', userId, shared: false, key: 'secretkey', value: { v: userId === source ? 'from-source' : 'from-target' },
    writtenByKind: 'AGENT', ...over,
  } });
  await db.$executeRaw`UPDATE chatbot_values SET updated_at = ${when.toISOString()}::timestamp(3) WHERE id = ${row.id}`;
  return row.id;
}
const item = (who: string, when: Date, itemKey: string, over: Over = {}) => value(who, when, { shape: 'LIST_ITEM', itemKey, ...over });
const logOf = (who: string, when: Date, over: Over = {}) =>
  value(who, when, { shape: 'LOG', logNextSeq: 2, value: { entries: [{ seq: 1, at: at(1), value: 'secretvalue' }] }, ...over });

const merge = () => mergeUsers(db, { sourceUserId: source, targetUserId: target });
const refusalOf = () => merge().then(() => null, (e: unknown) => e as GraphQLError);
const get = (id: string) => db.chatbotValue.findUnique({ where: { id } });
/** Every value row as it is: what a refused merge must leave exactly in place. */
const everyRow = () => db.chatbotValue.findMany({ orderBy: { id: 'asc' } });

/** A refusal names its case by code and a count, never a key, a value, a person or a row id (the real ids, BLIND F4). */
async function expectNamesNothing(error: GraphQLError | null) {
  const said = JSON.stringify([error?.message, error?.extensions]);
  expect(error?.message).not.toContain('{');
  for (const secret of ['secretkey', 'secretvalue', 'secretitem', source, target, ...(await everyRow()).map((r) => r.id)]) {
    expect(said).not.toContain(secret);
  }
}

/** The settle report lines written while `run` runs (shared logger, BLIND .2 F1). */
async function reportsDuring(run: () => Promise<unknown>) {
  const lines: string[] = [];
  const undo = redirectLogOutput((line) => { lines.push(line); }, 'info');
  try { await run(); } finally { undo(); }
  return lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'merge.chatbot_values_shape_settled');
}

async function expectUnmerged(before: unknown) {
  expect(await everyRow()).toEqual(before);
  expect((await db.user.findUnique({ where: { id: source } }))?.deletedAt).toBeNull();
  expect(await db.userMerge.count({ where: { sourceUserId: source } })).toBe(0);
}

describe('#9545 p2 (1) the two-shape settle pairs a name by its whole place, never by key alone', () => {
  // SECURITY AT0.20109.2.12 P3-3 on #9427. Each case puts the same key in two places that differ in one component, in two
  // shapes, the survivor's written later: paired by key alone, the source's value would be settled away.
  // The places are read when the test runs: the ids are made in beforeEach.
  const cases: Array<[string, () => [Over, Over]]> = [
    ['App', () => [{ appId }, { appId: otherAppId }]],
    ['memory', () => [{}, { memoryId }]],
    ['task', () => [{ scope: 'TASK', taskId: 'task-1' }, { scope: 'TASK', taskId: 'task-2' }]],
    ['Channel', () => [{ scope: 'CHANNEL', channelId }, { scope: 'CHANNEL', channelId: otherChannelId }]],
  ];
  it.each(cases)('another %s: a SINGLE on the source and a LIST_ITEM on the survivor both stay and both move', async (_, places) => {
    const [mine, theirs] = places();
    const s = await value(source, T0, mine);
    const t = await item(target, T1, 'secretitem', theirs);
    await merge();
    expect(await get(s)).toMatchObject({ userId: target, shape: 'SINGLE', value: { v: 'from-source' } });
    expect(await get(t)).toMatchObject({ userId: target, shape: 'LIST_ITEM', value: { v: 'from-target' } });
  });

  it.each(cases)('another %s: a LIST_ITEM on the source written earlier than a SINGLE on the survivor both stay', async (_, places) => {
    const [theirs, mine] = places();
    const s = await item(source, T0, 'secretitem', mine);
    const t = await value(target, T1, theirs);
    await merge();
    expect((await get(s))?.userId).toBe(target);
    expect((await get(t))?.userId).toBe(target);
  });
});

describe('#9545 p2 (2) a name in more than one shape inside one account refuses the merge and changes nothing', () => {
  // Xenophon's ruling on #9545: the state cor:cht:010:02 says cannot exist means a write door failed; deleting under it would
  // lose a person's words, so the merge refuses loudly, with a coded error, and leaves every row.
  const mixed = async (who: string, when: Date) => [await value(who, when), await item(who, when, 'secretitem')];

  it('a mixed set on the source, a clean SINGLE on the survivor', async () => {
    await mixed(source, T1);
    await value(target, T0); // the survivor's SINGLE in the same place
    const before = await everyRow();
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_SHAPES_MIXED');
    expect(error?.extensions?.valueCount).toBe(1);
    await expectNamesNothing(error);
    await expectUnmerged(before);
  });

  it('a mixed set on the survivor, a clean LIST_ITEM on the source written later', async () => {
    await mixed(target, T0);
    await item(source, T1, 'other1');
    const before = await everyRow();
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_SHAPES_MIXED');
    await expectNamesNothing(error);
    await expectUnmerged(before);
  });

  it('both accounts hold the same mixed set (on main the older side is deleted wholesale): refused, every row stays', async () => {
    await mixed(source, T1);
    await mixed(target, T0);
    const before = await everyRow();
    expect(before).toHaveLength(4);
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_SHAPES_MIXED');
    expect(error?.extensions?.valueCount).toBe(2);
    await expectNamesNothing(error);
    await expectUnmerged(before);
  });

  it('a mixed set in one account alone, the other holding nothing under the name, still refuses', async () => {
    await mixed(source, T0);
    const before = await everyRow();
    expect((await refusalOf())?.extensions?.code).toBe('MERGE_CHATBOT_SHAPES_MIXED');
    await expectUnmerged(before);
  });

  it('a mixed set on the survivor alone, the source holding nothing under the name, still refuses (BLIND F2)', async () => {
    await mixed(target, T0);
    await value(source, T1, { key: 'othername' });
    const before = await everyRow();
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_SHAPES_MIXED');
    expect(error?.extensions?.valueCount).toBe(1);
    await expectUnmerged(before);
  });

  it('first-row mutant: a side whose first row (by id) has the other side\'s shape is still refused', async () => {
    // Ordered by id, the source's first row is a LIST_ITEM like the survivor's; a rule reading only that row sees no clash.
    await item(source, T1, 'secretitem');
    await value(source, T1);
    await item(target, T0, 'other1');
    const before = await everyRow();
    expect((await refusalOf())?.extensions?.code).toBe('MERGE_CHATBOT_SHAPES_MIXED');
    await expectUnmerged(before);
  });

  it('two shapes under one key in two places of one account are two names, not a mixed set', async () => {
    const s1 = await value(source, T0);
    const s2 = await item(source, T0, 'secretitem', { appId: otherAppId });
    await merge();
    expect((await get(s1))?.userId).toBe(target);
    expect((await get(s2))?.userId).toBe(target);
  });
});

describe('#9545 p3 (3) coded refusals, every log read before the first write', () => {
  it('a malformed log in a place both accounts have refuses MERGE_CHATBOT_LOG_MALFORMED and changes nothing', async () => {
    // A well-formed pair first, so a merge that wrote as it read would already have appended to it.
    await logOf(source, T0, { key: 'goodlog' });
    await logOf(target, T0, { key: 'goodlog' });
    await logOf(source, T0, { value: { entries: [{ seq: '1', at: at(1), value: 'secretvalue' }] } });
    await logOf(target, T0);
    await value(source, T1, { key: 'single' });
    await value(target, T0, { key: 'single' });
    const before = await everyRow();
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_LOG_MALFORMED');
    expect(error?.extensions?.valueCount).toBe(1);
    await expectNamesNothing(error);
    await expectUnmerged(before);
  });

  it('a refused merge that would also have settled a clash writes no settle report (BLIND F1)', async () => {
    await value(source, T1);
    await item(target, T0, 'secretitem');
    await logOf(source, T0, { key: 'badlog', value: { entries: 'secretvalue' } });
    await logOf(target, T0, { key: 'badlog' });
    const before = await everyRow();
    let error: GraphQLError | null = null;
    const reports = await reportsDuring(async () => { error = await refusalOf(); });
    expect((error as GraphQLError | null)?.extensions?.code).toBe('MERGE_CHATBOT_LOG_MALFORMED');
    expect(reports).toEqual([]);
    await expectUnmerged(before);
  });

  it('a malformed log on the survivor\'s side refuses as well', async () => {
    await logOf(source, T0);
    await logOf(target, T0, { value: { entries: [{ seq: 1, at: 'secretvalue', value: 1 }] } });
    const before = await everyRow();
    expect((await refusalOf())?.extensions?.code).toBe('MERGE_CHATBOT_LOG_MALFORMED');
    await expectUnmerged(before);
  });

  it('two causes at once: a mixed name is judged before a sealed log (BLIND F3)', async () => {
    await value(source, T0);
    await item(source, T0, 'secretitem');
    await logOf(source, T0, { key: 'sealed', memoryId, isEncrypted: true });
    await logOf(target, T0, { key: 'sealed', memoryId, isEncrypted: true });
    expect((await refusalOf())?.extensions?.code).toBe('MERGE_CHATBOT_SHAPES_MIXED');
  });

  it('two causes at once: a sealed log is refused as sealed, never parsed as malformed (BLIND F3)', async () => {
    // A sealed value is ciphertext, not the log format: parsing it first would answer MALFORMED for an encrypted log.
    await logOf(source, T0, { memoryId, isEncrypted: true, value: { ciphertext: 'secretvalue' } });
    await logOf(target, T0, { memoryId, isEncrypted: true, value: { ciphertext: 'secretvalue' } });
    await logOf(source, T0, { key: 'badlog', value: { entries: 'secretvalue' } });
    await logOf(target, T0, { key: 'badlog' });
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_LOG_ENCRYPTED');
    expect(error?.extensions?.valueCount).toBe(1);
  });

  it('an encrypted pair refuses MERGE_CHATBOT_LOG_ENCRYPTED with a count', async () => {
    await logOf(source, T0, { memoryId, isEncrypted: true });
    await logOf(target, T0, { memoryId, isEncrypted: true });
    const before = await everyRow();
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_LOG_ENCRYPTED');
    expect(error?.extensions?.valueCount).toBe(1);
    await expectNamesNothing(error);
    await expectUnmerged(before);
  });
});

describe('#9545 p3 (3) a refused move rolls back the deletions the merge made before it', () => {
  afterEach(async () => {
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS cvg9545_refuse_move ON chatbot_values');
    await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS cvg9545_refuse_move()');
  });

  it('the loser of a same-name pair is back, the source account is live and unmerged', async () => {
    const loser = await value(target, T0);
    await value(source, T1);
    await value(source, T0, { key: 'other' });
    await db.$executeRawUnsafe(`CREATE FUNCTION cvg9545_refuse_move() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'cvg9545 move refused'; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER cvg9545_refuse_move BEFORE UPDATE OF user_id ON chatbot_values
      FOR EACH ROW WHEN (OLD.user_id IS DISTINCT FROM NEW.user_id) EXECUTE FUNCTION cvg9545_refuse_move()`);
    const before = await everyRow();
    await expect(merge()).rejects.toThrow(/cvg9545 move refused/);
    expect((await get(loser))?.userId).toBe(target);
    await expectUnmerged(before);
  });
});

describe('#9545 p3 (4) a log encrypted on one side only refuses: plaintext is never appended into a sealed log', () => {
  it.each([['the source', true, false], ['the survivor', false, true]])('encrypted on %s alone', async (_, sSealed, tSealed) => {
    await logOf(source, T0, { memoryId, isEncrypted: sSealed });
    await logOf(target, T0, { memoryId, isEncrypted: tSealed });
    const before = await everyRow();
    const error = await refusalOf();
    expect(error?.extensions?.code).toBe('MERGE_CHATBOT_LOG_ENCRYPTED');
    await expectNamesNothing(error);
    await expectUnmerged(before);
  });
});

describe('#9545 p3 (7) the settle report goes through the shared logger, a count only', () => {
  it('one line with exactly the logger\'s own fields, the event and the count (BLIND F4)', async () => {
    await value(source, T1);
    await item(target, T0, 'secretitem');
    await item(target, T0, 'secretitem2');
    const report = await reportsDuring(merge);
    expect(report).toHaveLength(1);
    expect(Object.keys(report[0]).sort()).toEqual(['deleted', 'event', 'level', 'msg', 'release', 'service', 'time']);
    expect(report[0]).toMatchObject({ level: 'info', event: 'merge.chatbot_values_shape_settled', deleted: 2 });
    const line = JSON.stringify(report[0]);
    for (const secret of ['secretkey', 'secretitem', 'from-', source, target]) expect(line).not.toContain(secret);
  });
});

describe('#9545 p3 (6) the merge on a large fixture: every rule, the expected output computed here', () => {
  it('420 names across singles, lists, logs and settles end exactly as the rules say', async () => {
    // A reference model of the rules (store.ts doc comment), independent of the merge's own grouping.
    const expectKept = new Set<string>();
    const expectGone = new Set<string>();
    const logPairs: Array<{ t: string; s: string }> = [];
    const expectShared = new Set<string>();
    const n = 60;
    for (let i = 0; i < n; i++) {
      const when = (k: number) => [T0, T1, T2][(i + k) % 3];
      // A single both have: the later write stays, a tie keeps the survivor's.
      const sS = await value(source, when(0), { key: `s${i}` });
      const sT = await value(target, when(i % 2), { key: `s${i}` });
      const sourceWins = when(0).getTime() > when(i % 2).getTime();
      (sourceWins ? expectKept : expectGone).add(sS); (sourceWins ? expectGone : expectKept).add(sT);
      // A list both have, overlapping in one item, with mixed share settings on odd i.
      const lS1 = await item(source, when(1), 'x', { key: `l${i}`, shared: i % 2 === 1 });
      const lS2 = await item(source, when(0), 'y', { key: `l${i}` });
      const lT1 = await item(target, when(2), 'x', { key: `l${i}` });
      const lT2 = await item(target, when(0), 'z', { key: `l${i}` });
      const itemSourceWins = when(1).getTime() > when(2).getTime();
      (itemSourceWins ? expectKept : expectGone).add(lS1); (itemSourceWins ? expectGone : expectKept).add(lT1);
      for (const id of [lS2, lT2]) expectKept.add(id);
      // A clash of shapes: the side written last stays whole.
      const cS = await value(source, when(0), { key: `c${i}` });
      const cT1 = await item(target, when(1), 'p', { key: `c${i}` });
      const cT2 = await item(target, when(2), 'q', { key: `c${i}` });
      const clashSourceWins = when(0).getTime() > Math.max(when(1).getTime(), when(2).getTime());
      for (const id of clashSourceWins ? [cT1, cT2] : [cS]) expectGone.add(id);
      for (const id of clashSourceWins ? [cS] : [cT1, cT2]) expectKept.add(id);
      // A log both have: appended, the source's row goes.
      const gS = await logOf(source, T0, { key: `g${i}` });
      const gT = await logOf(target, T0, { key: `g${i}` });
      expectGone.add(gS); expectKept.add(gT); logPairs.push({ t: gT, s: gS });
      // A name only the source has, in another App.
      expectKept.add(await value(source, when(0), { key: `o${i}`, appId: otherAppId }));
      // The same keys again in another App, shared (BLIND F4): another name each, kept whole and still shared.
      for (const id of [await value(source, when(1), { key: `s${i}`, appId: otherAppId, shared: true }),
        await item(source, when(2), 'x', { key: `l${i}`, appId: otherAppId, shared: true })]) { expectKept.add(id); expectShared.add(id); }
    }
    await merge();
    const rows = await everyRow();
    expect(new Set(rows.map((r) => r.id))).toEqual(expectKept);
    expect(rows.every((r) => r.userId === target)).toBe(true);
    // Odd lists mixed share settings (a shared source item 'x'): whatever stays of them is not shared. The other App's shared
    // names keep their setting: neither over- nor under-unsharing passes.
    expect(new Set(rows.filter((r) => r.shared === true).map((r) => r.id))).toEqual(expectShared);
    for (const { t } of logPairs) {
      const row = rows.find((r) => r.id === t);
      expect(row?.value).toEqual({ entries: [{ seq: 1, at: at(1), value: 'secretvalue' }, { seq: 2, at: at(1), value: 'secretvalue' }] });
      expect(row?.logNextSeq).toBe(3);
    }
    for (const id of expectGone) expect(rows.some((r) => r.id === id)).toBe(false);
  }, 60_000);
});

/**
 * Optional (5) on #9545 (BLIND .2 F4, SECURITY .3 P3-1): a value changed or deleted while the merge waits at an account
 * anchor. The merge's snapshot predates the wait (findings:serializable-advisory-wait-keeps-old-snapshot).
 */
describe('#9545 p3 (5) a value changed or deleted while the merge waits at an account anchor', () => {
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

  it('a source value rewritten later during the wait wins over the survivor\'s', async () => {
    const s = await value(source, T0);
    const t = await value(target, T1);
    await writeWhileMergeWaits(() => source, (tx) => tx.$executeRaw`UPDATE chatbot_values
      SET value = '{"v":"rewritten"}'::jsonb, updated_at = ${T2.toISOString()}::timestamp(3) WHERE id = ${s}`);
    expect(await get(t)).toBeNull();
    expect(await get(s)).toMatchObject({ userId: target, value: { v: 'rewritten' } });
  });

  it('a survivor value deleted during the wait leaves the source\'s to move', async () => {
    const s = await value(source, T0);
    const t = await value(target, T1);
    await writeWhileMergeWaits(() => target, (tx) => tx.$executeRaw`DELETE FROM chatbot_values WHERE id = ${t}`);
    expect(await get(s)).toMatchObject({ userId: target, value: { v: 'from-source' } });
  });
});
