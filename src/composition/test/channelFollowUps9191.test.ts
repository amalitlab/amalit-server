/**
 * #9191 PR B (follow-ups of #9185 / #8892): items 2, 3, 6 and 7.
 *
 * 2. `assertNoProtectedReach` takes the `rows` reach and `movingChannelId`, and `assertBatchMutable` calls it on both paths, so the
 *    two cannot drift: one parity matrix over every (locs, reach, moving) shape asks both and demands the same answer.
 * 3. The merge result and the partial-merge report count the Channels moved (`channelsMovedCount`, `partialMerge.channelsMoved`).
 * 6. A merge's Channel phase locks the target's memory row FOR SHARE before it re-reads the target's class and owner: a transfer
 *    that commits in between is seen, and the Channel is not moved into a private memory whose owner it has other members against
 *    (lock order: the memory structure key, the memory row, then the path locks).
 * 7. `refuseMergeChannelCollisions` refuses a source row at or under a target Channel's address, live or deleted, with one test.
 */
import { Client } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { waitForLockWaiters } from '../../shared/test/lockWait.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { assertBatchMutable, assertNoProtectedReach } from '../../modules/core/lib/bulkMutationGate.js';
import { mergeMemoryGraph } from '../../modules/core/controller/operations/mergeMemories.js';

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const as = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let other: { id: string };
let src: { id: string; urn: string };
let tgt: { id: string; urn: string };

const mkNode = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, ...extra } });
const knowledge = (slug: string) =>
  db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: 'knowledge', visibility: 'ORGANIZATION' } });
const channelIn = async (memoryId: string, loc: string, members: string[] = [admin.id]) => {
  const { channel } = await ensureChannelWithRoot(db, { memoryId, loc, name: loc.split(':').pop()!, createdBy: admin.id });
  for (const userId of members) await db.channelMember.create({ data: { channelId: channel.id, userId } });
  return channel;
};
async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return 'OK'; } catch (e) { return String((e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message); }
}
const merge = (source: string, target: string) => M.mergeMemories({}, { input: { source, target, deleteSourceMem: true } }, as(admin.id));

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'f9191', urn: `f9191-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 919101, githubUsername: `f9191-admin-${t}` } });
  other = await db.user.create({ data: { id: generateId(), githubId: 919102, githubUsername: `f9191-other-${t}` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: other.id, role: 'CONTRIBUTOR' },
  ] });
  src = await knowledge('src');
  tgt = await knowledge('tgt');
});

describe('item 2: one protected-reach routine', () => {
  const asked = async (fn: () => Promise<unknown>) => (await codeOf(fn()));
  const CASES: Array<{ name: string; locs: string[]; reach: 'subtree' | 'rows'; moving: boolean }> = [
    { name: 'an ancestor row, subtree reach', locs: ['chats'], reach: 'subtree', moving: false },
    { name: 'an ancestor row, rows reach', locs: ['chats'], reach: 'rows', moving: false },
    { name: 'the address itself, rows reach', locs: ['chats:team'], reach: 'rows', moving: false },
    { name: 'the address itself, rows reach, that Channel moving', locs: ['chats:team'], reach: 'rows', moving: true },
    { name: 'a row under the address, subtree reach', locs: ['chats:team:messages:1'], reach: 'subtree', moving: false },
    { name: 'a row under the address, subtree reach, that Channel moving', locs: ['chats:team:messages:1'], reach: 'subtree', moving: true },
    { name: 'an unrelated row, rows reach', locs: ['plain'], reach: 'rows', moving: false },
  ];

  it.each(CASES)('assertBatchMutable and assertNoProtectedReach answer alike: $name', async ({ locs, reach, moving }) => {
    const ch = await channelIn(src.id, 'chats:team');
    const movingChannelId = moving ? ch.id : undefined;
    const direct = await asked(() => assertNoProtectedReach(db, src.id, locs, 'merge', { reach, movingChannelId }));
    const batch = await asked(() => db.$transaction((tx) => assertBatchMutable(tx, [src.id], locs.map((loc) => ({ loc })), 'merge', { protectedReach: reach, movingChannelId })));
    expect(batch).toBe(direct);
  });

  it('the options decide the answer (the matrix is not all one answer)', async () => {
    const ch = await channelIn(src.id, 'chats:team');
    const ask = (locs: string[], opts: Parameters<typeof assertNoProtectedReach>[4]) => codeOf(assertNoProtectedReach(db, src.id, locs, 'merge', opts));
    expect(await ask(['chats'], { reach: 'subtree' })).toBe('LOC_PROTECTED'); // a row's subtree would take the Channel with it
    expect(await ask(['chats'], { reach: 'rows' })).toBe('OK'); // a merge page moves the row alone
    expect(await ask(['chats:team'], { reach: 'rows' })).toBe('LOC_PROTECTED');
    expect(await ask(['chats:team'], { reach: 'rows', movingChannelId: ch.id })).toBe('OK');
    expect(await ask(['chats:team'], { reach: 'rows', movingChannelId: generateId() })).toBe('LOC_PROTECTED'); // only the moving Channel is exempt
  });
});

describe('item 3: the merge counts the Channels it moved', () => {
  const args = () => ({
    ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: src.id, targetMemoryId: tgt.id, fields: new Set<never>(),
    deleteSourceMem: false, editor: { userId: admin.id, info: null, workerId: null, agentId: null } as never,
  });

  it('mergeMemoryGraph answers channelsMovedCount: one per Channel moved, 0 when there is none', async () => {
    await mkNode(src.id, 'plain');
    expect(await mergeMemoryGraph(db, args())).toMatchObject({ channelsMovedCount: 0, relocatedCount: 1 });
    await mkNode(src.id, 'plain2');
    await channelIn(src.id, 'chats:a');
    await channelIn(src.id, 'chats:b');
    expect(await mergeMemoryGraph(db, args())).toMatchObject({ channelsMovedCount: 2 });
  });

  it('a refusal after one Channel moved reports partialMerge.channelsMoved: 1', async () => {
    const a = await channelIn(src.id, 'chats:a');
    const b = await channelIn(src.id, 'chats:b', [admin.id, other.id]);
    await mkNode(src.id, 'plain');
    // The target turns private (owner: admin) once the node pages ran: chats:a (only admin) moves, chats:b (also `other`) refuses.
    const transaction = db.$transaction.bind(db);
    let flipped = false;
    vi.spyOn(db, '$transaction').mockImplementation((async (...x: unknown[]) => {
      if (!flipped && (await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })) === 0) {
        flipped = true;
        await db.memory.update({ where: { id: tgt.id }, data: { class: 'private', userId: admin.id, visibility: null } });
      }
      return (transaction as (...y: unknown[]) => unknown)(...x);
    }) as never);
    let error: { extensions?: Record<string, unknown> } | undefined;
    try { await merge(src.id, tgt.id); } catch (e) { error = e as typeof error; }
    expect(flipped).toBe(true);
    expect(error?.extensions).toMatchObject({ code: 'CHANNEL_MEMBERS_NOT_ADMITTED', channelId: b.id, partialMerge: { applied: true, channelsMoved: 1 } });
    expect((await db.channel.findUniqueOrThrow({ where: { id: a.id } })).memoryId).toBe(tgt.id);
    expect((await db.channel.findUniqueOrThrow({ where: { id: b.id } })).memoryId).toBe(src.id);
  });
});

describe('item 6: the target row is locked FOR SHARE before the per-Channel re-read', () => {
  it('a transfer that commits while the Channel phase waits is seen: the Channel does not move into the private target', async () => {
    const ch = await channelIn(src.id, 'chats:team', [admin.id, other.id]);
    await mkNode(src.id, 'plain');
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    const transaction = db.$transaction.bind(db);
    let held = false;
    let released: Promise<unknown> = Promise.resolve();
    vi.spyOn(db, '$transaction').mockImplementation((async (...x: unknown[]) => {
      if (!held && (await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })) === 0) {
        held = true;
        // The node pages are done; the Channel phase is next. A transfer of the target to a private memory (owner: admin) is
        // in flight and uncommitted. The merge must wait for it; it commits once a backend is seen waiting on a lock.
        await holder.query('BEGIN');
        await holder.query("UPDATE memories SET class = 'private', user_id = $1, visibility = NULL WHERE id = $2", [admin.id, tgt.id]);
        released = waitForLockWaiters(db, 1, 4000).catch(() => undefined).then(() => holder.query('COMMIT'));
      }
      return (transaction as (...y: unknown[]) => unknown)(...x);
    }) as never);
    let error: { extensions?: Record<string, unknown> } | undefined;
    try { await merge(src.id, tgt.id); } catch (e) { error = e as typeof error; }
    await released;
    await holder.end();
    expect(held).toBe(true);
    expect(error?.extensions).toMatchObject({ code: 'CHANNEL_MEMBERS_NOT_ADMITTED', channelId: ch.id });
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(src.id);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).toBeNull();
  }, 30_000);
});

describe('item 7: a source row at or under a target Channel address refuses before anything moves, live or deleted', () => {
  // Pages of one node, in id order: the safe row's page would commit before the blocked row's page refuses it, unless the
  // preflight (`refuseMergeChannelCollisions`) refuses first. That is the only thing that keeps `plain` in the source.
  it.each([{ live: true }, { live: false }])('a target Channel (live: $live) refuses a source row under its address in the preflight', async ({ live }) => {
    const ch = await channelIn(tgt.id, 'chats:old');
    if (!live) await db.channel.update({ where: { id: ch.id }, data: { deletedAt: new Date() } });
    await db.node.create({ data: { id: 'a-9191-plain', memoryId: src.id, loc: 'plain', name: 'plain' } });
    await db.node.create({ data: { id: 'z-9191-blocked', memoryId: src.id, loc: 'chats:old:x', name: 'x' } });
    let code = 'OK';
    try {
      await mergeMemoryGraph(db, {
        ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: src.id, targetMemoryId: tgt.id, fields: new Set<never>(),
        deleteSourceMem: false, editor: { userId: admin.id, info: null, workerId: null, agentId: null } as never, batchSize: 1, classifyPageSize: 1,
      });
    } catch (e) { code = String((e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message); }
    expect(code).toBe('LOC_PROTECTED');
    expect(await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })).toBe(1); // nothing moved: no partial merge
    expect(await db.node.count({ where: { memoryId: tgt.id, loc: 'plain' } })).toBe(0);
  });
});
