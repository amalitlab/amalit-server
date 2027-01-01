/**
 * amalit-server#9980 (QATX = a, Holger 2027-01-01; hrn:node:hadronmemory.com:specs:cor:cht:010:02): a merge of two
 * memories of different Apps is refused, with its own code, while a chat that would move holds saved values of its own.
 * Nothing is moved, restamped or deleted then. Through the real `mergeMemories`:
 *   - acceptance 1: source and target of different Apps, a chat with a `channel.` or a `channel.user.` value: refused with
 *     MERGE_CHAT_VALUES_OF_OTHER_APP, and both memories, the chat and its values are as they were;
 *   - acceptance 2: the refusal says how many chats, and never a value's name or content, a chat id or an App name;
 *   - gate condition 2: a target with no App and a source with no App count as a different App; two with no App do not;
 *   - acceptance 4: with no such value, or within one App, the merge goes through as today and the values move (QAOG);
 *   - condition 3: a caller who may not merge gets the refusal they get today, value or none;
 *   - acceptance 5 / condition 5: a value saved after the merge's first look and before its chat moves is refused in the
 *     chat's own transaction, so no chat lands in the other App's memory with a value stamped to the first App.
 *
 * Red on main 640db6c06a: every merge goes through and the values move with the chat, still stamped with the first App.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { lockPathForCreateUnder } from '../../modules/core/lib/nodeSubtreeLock.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const as = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;
const CODE = 'MERGE_CHAT_VALUES_OF_OTHER_APP';

let org: { id: string; urn: string };
let admin: string;
let stranger: string;
let appA: string;
let appB: string;
let src: { id: string; urn: string };
let tgt: { id: string; urn: string };

/** A group memory the caller owns as a member: an App's group is written by its members (#5027), with or without an App. */
const group = async (slug: string, appId: string | null) => {
  const m = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: 'group', visibility: 'GROUP', appId },
    select: { id: true, urn: true },
  });
  await db.memoryMember.create({ data: { memoryId: m.id, userId: admin, role: 'owner' } });
  return m;
};
const channelIn = async (memoryId: string, loc: string) => {
  const { channel } = await ensureChannelWithRoot(db, { memoryId, loc, name: loc.split(':').pop()!, createdBy: admin });
  await db.channelMember.create({ data: { channelId: channel.id, userId: admin } });
  return channel.id;
};
const value = async (row: { channelId: string; userId?: string; key: string; appId?: string }) => (await db.chatbotValue.create({ data: {
  appId: row.appId ?? appA, scope: 'CHANNEL', channelId: row.channelId, memoryId: src.id,
  userId: row.userId ?? null, shared: row.userId ? false : null, key: row.key, value: { secret: `content-of-${row.key}` }, writtenByKind: 'AGENT',
} })).id;
const merge = (deleteSourceMem = false, caller = admin) =>
  M.mergeMemories({}, { input: { source: src.id, target: tgt.id, deleteSourceMem } }, as(caller));
async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string; extensions: Record<string, unknown> }> {
  try { await p; return { code: 'OK', message: '', extensions: {} }; } catch (e) {
    const extensions = ((e as { extensions?: Record<string, unknown> }).extensions ?? {});
    return { code: String(extensions.code ?? (e as Error).message), message: (e as Error).message, extensions };
  }
}
/** Everything a refused merge must leave as it was: the memories, the chats, their nodes, the values. */
const snapshot = async () => ({
  memories: await db.memory.findMany({ where: { id: { in: [src.id, tgt.id] } }, select: { id: true, appId: true, deletedAt: true }, orderBy: { id: 'asc' } }),
  channels: await db.channel.findMany({ select: { id: true, memoryId: true, deletedAt: true }, orderBy: { id: 'asc' } }),
  nodes: await db.node.findMany({ select: { id: true, memoryId: true, loc: true, deletedAt: true }, orderBy: { id: 'asc' } }),
  values: await db.chatbotValue.findMany({ orderBy: { id: 'asc' } }),
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'xam', urn: `xam-${t}` } });
  admin = (await db.user.create({ data: { id: generateId(), githubId: 998001, githubUsername: `xam-admin-${t}`, handle: `xam-admin-${t}` } })).id;
  stranger = (await db.user.create({ data: { id: generateId(), githubId: 998002, githubUsername: `xam-stranger-${t}`, handle: `xam-stranger-${t}` } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  appA = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Meal Planner', urn: `${org.urn}:planner` } })).id;
  appB = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Coach', urn: `${org.urn}:coach` } })).id;
  src = await group('src', appA);
  tgt = await group('tgt', appB);
});

describe('#9980 a merge across Apps is refused while a moving chat holds saved values (QATX = a)', () => {
  it.each([
    ['a channel. value', undefined],
    ['a channel.user. value', 'admin'],
  ] as const)('acceptance 1: %s in a source chat refuses the merge, and nothing changes', async (_label, person) => {
    const chat = await channelIn(src.id, 'chats:c1');
    await value({ channelId: chat, key: 'allergy', userId: person ? admin : undefined });
    await db.node.create({ data: { id: generateId(), memoryId: src.id, loc: 'plain', name: 'plain' } });
    const before = await snapshot();
    const out = await refusal(merge(true));
    expect(out.code).toBe(CODE);
    // Refused before anything committed: no partial merge.
    expect(out.extensions.partialMerge).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  });

  it('acceptance 2: the refusal counts the chats and names no value, content, chat or App', async () => {
    const one = await channelIn(src.id, 'chats:c1');
    const two = await channelIn(src.id, 'chats:c2');
    await channelIn(src.id, 'chats:empty');
    await value({ channelId: one, key: 'allergy' });
    await value({ channelId: one, key: 'diet', userId: admin });
    await value({ channelId: two, key: 'goal' });
    const out = await refusal(merge());
    expect(out.code).toBe(CODE);
    expect(out.extensions.chats).toBe(2);
    expect(out.message).toMatch(/\b2 chats\b/);
    expect(out.message).toMatch(/another App/);
    const said = JSON.stringify({ message: out.message, extensions: out.extensions });
    for (const hidden of ['allergy', 'diet', 'goal', 'content-of', one, two, appA, appB, 'Meal Planner', 'Coach', 'chats:c1']) {
      expect(said).not.toContain(hidden);
    }
  });

  it.each([
    ['a source of an App into a target with no App', 'A', null],
    ['a source with no App into a target of an App', null, 'B'],
  ] as const)('condition 2: %s counts as a different App and is refused', async (_label, from, to) => {
    await db.memory.update({ where: { id: src.id }, data: { appId: from === 'A' ? appA : null } });
    await db.memory.update({ where: { id: tgt.id }, data: { appId: to === 'B' ? appB : null } });
    const chat = await channelIn(src.id, 'chats:c1');
    await value({ channelId: chat, key: 'allergy' });
    const before = await snapshot();
    expect((await refusal(merge())).code).toBe(CODE);
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ['two memories with no App', null, null],
    ['two memories of one App', 'A', 'A'],
  ] as const)('condition 2 / acceptance 4: %s merge as today, and the values move with the chat (QAOG)', async (_label, from, to) => {
    await db.memory.update({ where: { id: src.id }, data: { appId: from === 'A' ? appA : null } });
    await db.memory.update({ where: { id: tgt.id }, data: { appId: to === 'A' ? appA : null } });
    const chat = await channelIn(src.id, 'chats:c1');
    const id = await value({ channelId: chat, key: 'allergy' });
    expect((await refusal(merge(true))).code).toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: chat } })).memoryId).toBe(tgt.id);
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id } })).memoryId).toBe(tgt.id);
  });

  it('acceptance 4: a merge across Apps with no value in a moving chat goes through as today', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    // A row of the chat kept with a third memory does not move, so it refuses nothing (it stays that memory's).
    const third = await group('third', appA);
    const straddle = (await db.chatbotValue.create({ data: {
      appId: appA, scope: 'CHANNEL', channelId: chat, memoryId: third.id, key: 'straddle', value: { v: 1 }, writtenByKind: 'AGENT',
    } })).id;
    // An App value kept with the source is not a chat's: it does not refuse either (the delete takes it, as today).
    await db.chatbotValue.create({ data: { appId: appA, scope: 'APP', memoryId: src.id, userId: admin, shared: false, key: 'app-x', value: { v: 1 }, writtenByKind: 'AGENT' } });
    expect((await refusal(merge(true))).code).toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: chat } })).memoryId).toBe(tgt.id);
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: straddle } })).memoryId).toBe(third.id);
  });

  it('condition 3: a caller who may not merge gets the same refusal with or without a value in the chat', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    const without = await refusal(merge(false, stranger));
    await value({ channelId: chat, key: 'allergy' });
    const withValue = await refusal(merge(false, stranger));
    expect(without.code).not.toBe('OK');
    expect(withValue).toEqual(without);
    expect(withValue.code).not.toBe(CODE);
  });

  it('acceptance 5 / condition 5: a value saved after the first look is refused in the chat\'s own transaction; the chat stays with it', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    const quiet = await channelIn(src.id, 'chats:c0');
    await db.node.create({ data: { id: generateId(), memoryId: src.id, loc: 'plain', name: 'plain' } });
    // The value is saved once the node pages have committed (the preflight found none), before the chats move.
    const transaction = db.$transaction.bind(db);
    let saved: string | null = null;
    vi.spyOn(db, '$transaction').mockImplementation((async (...x: unknown[]) => {
      if (saved === null && (await db.node.count({ where: { memoryId: src.id, loc: 'plain' } })) === 0) {
        saved = await value({ channelId: chat, key: 'allergy' });
      }
      return (transaction as (...y: unknown[]) => unknown)(...x);
    }) as never);
    const out = await refusal(merge(true));
    expect(saved).not.toBeNull();
    expect(out.code).toBe(CODE);
    // The node pages had committed: a partial merge, the source kept.
    expect(out.extensions.partialMerge).toMatchObject({ applied: true, sourceIntact: true });
    // One of two outcomes, never a third: the chat holding the value stayed in the source with it.
    expect((await db.channel.findUniqueOrThrow({ where: { id: chat } })).memoryId).toBe(src.id);
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: saved! } })).memoryId).toBe(src.id);
    expect(await db.memory.findUniqueOrThrow({ where: { id: src.id }, select: { deletedAt: true } })).toEqual({ deletedAt: null });
    // A chat with no value may still have moved before it; a chat of the other App never holds the first App's value.
    const moved = await db.channel.findMany({ where: { memoryId: tgt.id }, select: { id: true } });
    expect(moved.map((c) => c.id).filter((id) => id !== quiet)).toEqual([]);
    expect(await db.chatbotValue.count({ where: { channel: { memoryId: tgt.id } } })).toBe(0);
  });

  it('condition 5: a turn saving a value while the merge reaches its chat: the merge waits on the turn\'s lock, then refuses', async () => {
    const chat = await channelIn(src.id, 'chats:c1');
    const { chatRootNodeId } = await db.channel.findUniqueOrThrow({ where: { id: chat }, select: { chatRootNodeId: true } });
    // The turn as `withChatRootLock` takes it: the chat's `<loc>:messages` path lock, then the value, committed on release.
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let turnPid!: (pid: number) => void;
    const pid = new Promise<number>((r) => { turnPid = r; });
    let saved: string | null = null;
    const turn = db.$transaction(async (tx) => {
      await lockPathForCreateUnder(tx, src.id, 'chats:c1:messages', { ownsChannelRoot: chatRootNodeId });
      saved = (await tx.chatbotValue.create({ data: {
        appId: appA, scope: 'CHANNEL', channelId: chat, memoryId: src.id, key: 'allergy', value: { v: 1 }, writtenByKind: 'AGENT',
      }, select: { id: true } })).id;
      turnPid(await backendPid(tx));
      await released;
    }, { timeout: 30_000, maxWait: 10_000 });
    const holder = await pid;
    // The merge's first look sees no committed value, so it reaches the chat's move and waits there behind the turn.
    const merged = refusal(merge(true));
    await waitForLockWaitersBlockedBy(db, holder, 1, 15_000);
    release();
    await turn;
    const out = await merged;
    expect(out.code).toBe(CODE);
    expect((await db.channel.findUniqueOrThrow({ where: { id: chat } })).memoryId).toBe(src.id);
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: saved! } })).memoryId).toBe(src.id);
  });
});
