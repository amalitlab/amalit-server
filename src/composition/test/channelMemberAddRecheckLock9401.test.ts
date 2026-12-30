import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { appendChatMessage } from '../../modules/platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../modules/core/lib/nodeCrypto.js';
import { platformChannelsOfMemory } from '../../modules/platform/lib/channelsOfMemory.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';

// #9401: a Channel member add (addChannelMember, joinChannel) takes the lock a merge's and a transfer's member recheck holds,
// so no person is added between that recheck and the move into a private memory. The merge's Channel phase holds both
// memories' structure keys across its recheck and its move; the transfer holds the memory row FOR UPDATE. The add takes the
// host's structure key, then its memory row FOR SHARE, and judges the host again under them.
//
// Each race holds one side at a known point (the act right after its recheck, or the add before or inside its transaction),
// starts the other, and looks at what it does while the first is held. #9487 (PR 2) added the races that hold the add.

const mutations = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const asUser = (id: string, client: typeof db = db): Context => ({ workerCredential: null, db: client, userId: id, roles: [], clientId: `github:${id}` }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let other: { id: string };
let writer: { id: string };
let src: { id: string; urn: string };

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return String((e as { extensions?: { code?: string } }).extensions?.code ?? (e as Error).message);
  }
}

/** A transfer's outcome as one string: APPLIED, NOT_APPLIED, or the code it refused with. */
function transferOutcome(p: Promise<{ applied: boolean }>): Promise<string> {
  return p.then((r) => (r.applied ? 'APPLIED' : 'NOT_APPLIED'), (e) => codeOf(Promise.reject(e)));
}

/**
 * Every latch a test made, and every act it started: after each test each latch is opened and each act awaited, so a
 * failed assertion never leaves a transaction open for the next test's `cleanDb` (BLIND F9).
 */
const latches: Array<() => void> = [];
const started: Array<Promise<unknown>> = [];
function track<T>(p: Promise<T>): Promise<T> {
  started.push(p.catch(() => undefined));
  return p;
}

const LATCH_MS = 15_000;

/** A one-shot latch: the held side calls `reach` and awaits `opened`; the test awaits `reached()` (bounded) and calls `open`. */
function latch() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  latches.push(open);
  let reach!: () => void;
  const hit = new Promise<void>((r) => (reach = r));
  const reached = async (what = 'the held side') => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} not reached within ${LATCH_MS} ms`)), LATCH_MS)));
    try {
      await Promise.race([hit, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { open, opened, reach, reached };
}

async function backendPid(client: { $queryRaw: typeof db.$queryRaw }): Promise<number> {
  const [row] = await client.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
  return row!.pid;
}

/**
 * The backends of this test database that wait on a lock (`wait_event_type = 'Lock'`) one of `holders` holds. A backend
 * held by a test's latch is a holder; the only other act in flight is the one under test, so a backend blocked by a holder
 * is that act's own (BLIND F9: not any ungranted lock in the database).
 */
async function blockedBy(holders: number[]): Promise<number[]> {
  if (holders.length === 0) return [];
  const rows = await db.$queryRaw<{ pid: number }[]>`
    SELECT pid::int AS pid FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND pg_blocking_pids(pid) && ${holders}::int[]`;
  return rows.map((r) => r.pid);
}

/** Did `p` finish, or is a backend waiting on a lock one of `holders` holds? Whichever comes first. */
async function settledOrWaiting(p: Promise<unknown>, holders: number[]): Promise<'settled' | 'waiting'> {
  let settled = false;
  p.then(() => (settled = true), () => (settled = true));
  const until = Date.now() + LATCH_MS;
  while (Date.now() < until) {
    if (settled) return 'settled';
    if ((await blockedBy(holders)).length > 0) return 'waiting';
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`neither settled nor waiting after ${LATCH_MS} ms`);
}

/** Hold the act right after its member recheck inside its own transaction (the preflight's call, on `db`, passes). */
function holdAfterRecheck() {
  const l = latch();
  const real = platformChannelsOfMemory.personMemberOtherThan;
  let held = false;
  let pid = 0;
  vi.spyOn(platformChannelsOfMemory, 'personMemberOtherThan').mockImplementation((async (client: never, args: never) => {
    const out = await (real as (c: unknown, a: never) => Promise<unknown>)(client, args);
    if (client !== db && !held) {
      held = true;
      pid = await backendPid(client);
      l.reach();
      await l.opened;
    }
    return out;
  }) as never);
  return { ...l, pid: () => pid };
}

/**
 * A client for the add alone that holds each of its transactions at a latch, one latch per attempt (`addUnderHostLocks`
 * runs one transaction per attempt). `before`: after the gate and the door's checks, before the transaction starts, so an
 * act can run to its end between the add's gate and its locks. `inside`: after the add's write, with its locks held,
 * before it commits.
 */
function heldAddClient(where: 'before' | 'inside', attempts: number) {
  const holds = Array.from({ length: attempts }, () => latch());
  let attempt = 0;
  let pid = 0;
  const client = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== '$transaction') {
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => {
        const hold = holds[attempt++];
        if (hold && where === 'before') {
          hold.reach();
          await hold.opened;
        }
        return (target.$transaction as (f: (tx: any) => Promise<unknown>, o?: unknown) => Promise<unknown>)(async (tx) => {
          const out = await fn(tx);
          if (hold && where === 'inside') {
            pid = await backendPid(tx);
            hold.reach();
            await hold.opened;
          }
          return out;
        }, opts);
      };
    },
  });
  return { client, holds, pid: () => pid };
}

/** A post held in flight, after it took its locks (the memory row FOR SHARE, then the `<loc>:messages` path lock). */
async function heldPost(memoryId: string, rootId: string, loc: string) {
  const l = latch();
  let pid = 0;
  const done = track(appendChatMessage(db, { id: rootId, memoryId, loc }, await getMemoryEncryptionInfo(db, memoryId), async ({ tx, seq, msgNum }) => {
    pid = await backendPid(tx);
    l.reach();
    await l.opened;
    return tx.node.create({ data: { id: generateId(), memoryId, loc: `${loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq } });
  }, { asChannel: true }));
  await l.reached('the post');
  return { release: l.open, done, pid: () => pid };
}

async function channelIn(memoryId: string, loc = 'chats:team') {
  const { channel } = await ensureChannelWithRoot(db, { memoryId, loc, name: loc.split(':').pop()!, createdBy: admin.id });
  await db.channelMember.create({ data: { channelId: channel.id, userId: admin.id } });
  return channel;
}

async function memoryIn(name: string, extra: object = {}) {
  return db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge', visibility: 'ORGANIZATION', ...extra } });
}

async function workerIn() {
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'w', urn: `${org.urn}:w` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'a', urn: `${org.urn}:a`, visibility: 'ORGANIZATION' } });
  return db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Wren', slug: 'wren' } });
}

const merge = (source: string, target: string, deleteSourceMem: boolean) =>
  track(mutations.mergeMemories({}, { input: { source, target, deleteSourceMem } }, asUser(admin.id)));
const toPrivate = (memoryId: string) =>
  track(mutations.transferMemoryOwnership({}, { memoryRef: memoryId, userRef: admin.id, targetClass: 'private' }, asUser(admin.id)));

/** The invariant both acts guard: a live Channel in a private memory has no person member but the owner. */
async function strangersInPrivate(channelId: string): Promise<string[]> {
  const ch = await db.channel.findUniqueOrThrow({ where: { id: channelId }, select: { memory: { select: { class: true, userId: true } } } });
  if (ch.memory.class !== 'private') return [];
  const rows = await db.channelMember.findMany({ where: { channelId, removedAt: null, userId: { not: null } }, select: { userId: true } });
  return rows.map((r) => r.userId!).filter((u) => u !== ch.memory.userId);
}

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'r9401', urn: `r9401-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 940101, githubUsername: `r9401-admin-${t}` } });
  other = await db.user.create({ data: { id: generateId(), githubId: 940102, githubUsername: `r9401-other-${t}` } });
  writer = await db.user.create({ data: { id: generateId(), githubId: 940103, githubUsername: `r9401-writer-${t}` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: other.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: writer.id, role: 'ADMIN' },
  ] });
  src = await memoryIn('src');
});

afterEach(async () => {
  for (const open of latches.splice(0)) open();
  await Promise.all(started.splice(0));
  vi.restoreAllMocks();
});

describe('#9401: a member add waits for a merge or a transfer between its member recheck and its move', () => {
  it('merge into a private memory: an add made after the recheck waits, then is refused; the moved Channel holds no stranger', async () => {
    const ch = await channelIn(src.id);
    const priv = await memoryIn('priv', { class: 'private', userId: admin.id, visibility: undefined });
    const held = holdAfterRecheck();
    const merged = merge(src.id, priv.id, true);
    await held.reached('the merge');
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)));
    const state = await settledOrWaiting(add, [held.pid()]);
    held.open();
    const [mergeCode, addCode] = await Promise.all([codeOf(merged), codeOf(add)]);
    expect(await strangersInPrivate(ch.id), 'no person but the owner in a Channel of a private memory').toEqual([]);
    expect(mergeCode).toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(priv.id);
    expect(state, 'the add waits on the merge').toBe('waiting');
    expect(addCode).toBe('CHANNEL_MEMBER_PRIVATE_MEMORY');
  });

  it('merge into a private memory: a join made after the recheck waits, then is refused at the new host\'s read gate (#9487 item 6)', async () => {
    const ch = await channelIn(src.id);
    const priv = await memoryIn('priv', { class: 'private', userId: admin.id, visibility: undefined });
    const held = holdAfterRecheck();
    const merged = merge(src.id, priv.id, false);
    await held.reached('the merge');
    const join = track(mutations.joinChannel({}, { channelRef: ch.id }, asUser(writer.id)));
    const state = await settledOrWaiting(join, [held.pid()]);
    held.open();
    const [mergeCode, joinCode] = await Promise.all([codeOf(merged), codeOf(join)]);
    expect(await strangersInPrivate(ch.id), 'no person but the owner in a Channel of a private memory').toEqual([]);
    expect(mergeCode).toBe('OK');
    expect(state, 'the join waits on the merge').toBe('waiting');
    // The Channel moved, so the join starts again from the read gate on its new host, a private memory the joiner cannot
    // read: the gate's no-match answer, before any membership code (the order joinChannel states).
    expect(joinCode).toBe('CHANNEL_NOT_FOUND');
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: writer.id } })).toBe(0);
  });

  it('transfer into the private class: an add made after the recheck waits, then is refused', async () => {
    const ch = await channelIn(src.id);
    const held = holdAfterRecheck();
    const transfer = toPrivate(src.id);
    await held.reached('the transfer');
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)));
    const state = await settledOrWaiting(add, [held.pid()]);
    held.open();
    const [transferResult, addCode] = await Promise.all([transferOutcome(transfer), codeOf(add)]);
    expect(await strangersInPrivate(ch.id), 'no person but the owner in a Channel of a private memory').toEqual([]);
    expect(transferResult).toBe('APPLIED');
    expect(state, 'the add waits on the transfer').toBe('waiting');
    expect(addCode).toBe('CHANNEL_MEMBER_PRIVATE_MEMORY');
  });

  it('transfer into the private class: a join made after the recheck waits, then is refused', async () => {
    const ch = await channelIn(src.id);
    const held = holdAfterRecheck();
    const transfer = toPrivate(src.id);
    await held.reached('the transfer');
    const join = track(mutations.joinChannel({}, { channelRef: ch.id }, asUser(writer.id)));
    const state = await settledOrWaiting(join, [held.pid()]);
    held.open();
    const [transferResult, joinCode] = await Promise.all([transferOutcome(transfer), codeOf(join)]);
    expect(await strangersInPrivate(ch.id), 'no person but the owner in a Channel of a private memory').toEqual([]);
    expect(transferResult).toBe('APPLIED');
    expect(state, 'the join waits on the transfer').toBe('waiting');
    expect(joinCode).toBe('CHANNEL_MEMBER_PRIVATE_MEMORY');
  });

  it('transfer into the private class: a Worker add made after the recheck waits under the same locks, then is written (#9487 item 6)', async () => {
    const ch = await channelIn(src.id);
    const worker = await workerIn();
    const held = holdAfterRecheck();
    const transfer = toPrivate(src.id);
    await held.reached('the transfer');
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, workerRef: worker.id }, asUser(admin.id)));
    const state = await settledOrWaiting(add, [held.pid()]);
    held.open();
    const [transferResult, addCode] = await Promise.all([transferOutcome(transfer), codeOf(add)]);
    expect(transferResult).toBe('APPLIED');
    expect(state, 'the Worker add waits on the transfer').toBe('waiting');
    // D-004 limits persons only: the Worker is a member of the Channel, now in a private memory.
    expect(addCode).toBe('OK');
    expect(await db.channelMember.count({ where: { channelId: ch.id, workerId: worker.id, removedAt: null } })).toBe(1);
  });

  it('an add committed first is seen by the transfer recheck, which refuses (the other order)', async () => {
    const ch = await channelIn(src.id);
    expect(await codeOf(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)))).toBe('OK');
    expect(await transferOutcome(toPrivate(src.id))).toBe('CHANNEL_MEMBERS_NOT_ADMITTED');
  });

  it('the other order, concurrent: a transfer started while an add holds its locks waits, then its recheck refuses (#9487 item 6)', async () => {
    const ch = await channelIn(src.id);
    const held = heldAddClient('inside', 1);
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id, held.client)));
    await held.holds[0]!.reached('the add');
    const transfer = toPrivate(src.id);
    const state = await settledOrWaiting(transfer, [held.pid()]);
    held.holds[0]!.open();
    const [addCode, transferResult] = await Promise.all([codeOf(add), transferOutcome(transfer)]);
    expect(state, 'the transfer waits on the add').toBe('waiting');
    expect(addCode).toBe('OK');
    expect(transferResult).toBe('CHANNEL_MEMBERS_NOT_ADMITTED');
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).class).toBe('knowledge');
  });
});

describe('#9487: a Channel that moves, or a memory deleted, between the add\'s gate and its locks', () => {
  it('item 4: a merge that moves the Channel and tombstones its old host: the add starts again on the new host and is written', async () => {
    const ch = await channelIn(src.id);
    const dst = await memoryIn('dst');
    const held = heldAddClient('before', 1);
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id, held.client)));
    await held.holds[0]!.reached('the add');
    expect(await codeOf(merge(src.id, dst.id, true))).toBe('OK');
    // Premise: the add, gated on the old host, now meets a moved Channel AND a deleted old host.
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(dst.id);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src.id } })).deletedAt).not.toBeNull();
    held.holds[0]!.open();
    // The moved-Channel check comes before the host-deleted check (LOCAL F3 of #9414): otherwise CHANNEL_NOT_FOUND.
    expect(await codeOf(add)).toBe('OK');
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id, removedAt: null } })).toBe(1);
  });

  it('a Channel moved on every attempt: after the third, the add gives up with the gate\'s no-match answer and writes nothing', async () => {
    const ch = await channelIn(src.id);
    const hops = [src, await memoryIn('h1'), await memoryIn('h2'), await memoryIn('h3')];
    const held = heldAddClient('before', 3);
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id, held.client)));
    for (let i = 0; i < 3; i++) {
      await held.holds[i]!.reached(`attempt ${i + 1} of the add`);
      expect(await codeOf(merge(hops[i]!.id, hops[i + 1]!.id, false))).toBe('OK');
      held.holds[i]!.open();
    }
    expect(await codeOf(add)).toBe('CHANNEL_NOT_FOUND');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(hops[3]!.id);
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } })).toBe(0);
  });

  it('the host memory deleted between the gate and the locks: the add answers CHANNEL_NOT_FOUND and writes nothing', async () => {
    const ch = await channelIn(src.id);
    const held = heldAddClient('before', 1);
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id, held.client)));
    await held.holds[0]!.reached('the add');
    expect(await codeOf(mutations.deleteMemory({}, { ref: src.id }, asUser(admin.id)))).toBe('OK');
    held.holds[0]!.open();
    expect(await codeOf(add)).toBe('CHANNEL_NOT_FOUND');
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } })).toBe(0);
  });
  it('the host tombstoned with its Channel still live in it (no act does this today; the defensive check): CHANNEL_NOT_FOUND, nothing written', async () => {
    const ch = await channelIn(src.id);
    const held = heldAddClient('before', 1);
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id, held.client)));
    await held.holds[0]!.reached('the add');
    // deleteMemory deletes the Channels with the memory and a merge moves them first, so only a raw write makes this state.
    await db.memory.update({ where: { id: src.id }, data: { deletedAt: new Date() } });
    held.holds[0]!.open();
    expect(await codeOf(add)).toBe('CHANNEL_NOT_FOUND');
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } })).toBe(0);
  });
});

describe('#9401: no deadlock with a post or a delete (the lock order of #9191 item 1)', () => {
  it('a post in flight does not hold up an add: both finish', async () => {
    const ch = await channelIn(src.id);
    const post = await heldPost(src.id, ch.chatRootNodeId, ch.loc);
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)));
    expect(await settledOrWaiting(add, [post.pid()]), 'the add takes no lock a post holds').toBe('settled');
    post.release();
    expect(await codeOf(add)).toBe('OK');
    expect(await codeOf(post.done)).toBe('OK');
  });

  it('a transfer to the added person (their users row, then the memory row) and the add: both finish, no 40P01 (LOCAL F1)', async () => {
    const ch = await channelIn(src.id);
    // The transfer's own order, as `transferMemoryOwnership` takes it: the destination user's row FOR UPDATE
    // (`lockDestinationRoot`), then the memory row FOR UPDATE (`afterLock`). Held between the two.
    const l = latch();
    let pid = 0;
    const transferLike = track(db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${other.id} FOR UPDATE`;
      pid = await backendPid(tx);
      l.reach();
      await l.opened;
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${src.id} FOR UPDATE`;
    }, { timeout: 30_000 }));
    await l.reached('the transfer');
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)));
    expect(await settledOrWaiting(add, [pid]), 'the add waits for the user row').toBe('waiting');
    l.open();
    const [transferCode, addCode] = await Promise.all([codeOf(transferLike), codeOf(add)]);
    expect(transferCode, 'no deadlock (40P01)').toBe('OK');
    expect(addCode, 'no deadlock (40P01)').toBe('OK');
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id, removedAt: null } })).toBe(1);
  });

  it('a delete waiting on a post, and an add behind the delete: all three finish, and the add is refused', async () => {
    const ch = await channelIn(src.id);
    const post = await heldPost(src.id, ch.chatRootNodeId, ch.loc);
    const del = track(mutations.deleteMemory({}, { ref: src.id }, asUser(admin.id)));
    expect(await settledOrWaiting(del, [post.pid()]), 'the delete waits on the post').toBe('waiting');
    const deletePids = await blockedBy([post.pid()]);
    const add = track(mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)));
    // The add settles, or queues behind the delete's structure key: a backend the delete blocks.
    await settledOrWaiting(add, deletePids);
    post.release();
    const [postCode, delCode, addCode] = await Promise.all([codeOf(post.done), codeOf(del), codeOf(add)]);
    expect(postCode).toBe('OK');
    expect(delCode).toBe('OK');
    // BLIND F1: the add queued behind the delete's structure key, so it is judged after the delete and refused.
    expect(addCode, 'refused after the delete, never a deadlock (40P01) or a timeout').toBe('CHANNEL_NOT_FOUND');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).deletedAt, 'the Channel is deleted').not.toBeNull();
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } }), 'and no row was written for the add').toBe(0);
  });
});

describe('#9401: the member insert inside the add transaction (BLIND F2)', () => {
  it('two adds of the same person at once: one row, both answer it', async () => {
    const ch = await channelIn(src.id);
    const [a, b] = await Promise.all([
      mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)),
      mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)),
    ]);
    expect(a.id).toBe(b.id);
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } })).toBe(1);
  });

  it('a removed row comes back as the same row', async () => {
    const ch = await channelIn(src.id);
    const first = await mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id));
    await db.channelMember.update({ where: { id: first.id }, data: { removedAt: new Date(), removedBy: admin.id } });
    const back = await mutations.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id));
    expect(back.id).toBe(first.id);
    expect(back.removedAt).toBeNull();
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } })).toBe(1);
  });

  it('a Worker is added under the same locks, in a private memory too (D-004 limits persons only)', async () => {
    const priv = await memoryIn('priv', { class: 'private', userId: admin.id, visibility: undefined });
    const ch = await channelIn(priv.id);
    const worker = await workerIn();
    const row = await mutations.addChannelMember({}, { channelRef: ch.id, workerRef: worker.id }, asUser(admin.id));
    expect(row).toMatchObject({ channelId: ch.id, workerId: worker.id, removedAt: null });
    const again = await mutations.addChannelMember({}, { channelRef: ch.id, workerRef: worker.id }, asUser(admin.id));
    expect(again.id).toBe(row.id);
  });
});
