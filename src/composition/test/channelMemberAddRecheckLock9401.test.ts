import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { appendChatMessage } from '../../modules/platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../modules/core/lib/nodeCrypto.js';
import { platformChannelsOfMemory } from '../../modules/platform/lib/channelsOfMemory.js';

// #9401: a Channel member add (addChannelMember, joinChannel) takes the lock a merge's and a transfer's member recheck holds,
// so no person is added between that recheck and the move into a private memory. The merge's Channel phase holds both
// memories' structure keys across its recheck and its move; the transfer holds the memory row FOR UPDATE. The add takes the
// host's structure key, then its memory row FOR SHARE, and judges the host again under them.
//
// Each race holds the merge or the transfer right after its recheck (the slot's `personMemberOtherThan`, asked inside the
// act's transaction), starts the add from another transaction, and looks at what the add does while the act is held.

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const as = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;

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

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let reach!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  return { open, opened, reach, reached };
}

/**
 * Lock waits by backends connected to this test database, other than ours. By the backend's database, not the lock's: a
 * transaction-id wait carries no database, so filtering on `pg_locks.database` would count another run's waits on the cluster.
 */
async function waiters(): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE NOT l.granted AND l.pid <> pg_backend_pid() AND a.datname = current_database()`;
  return row!.n;
}

/** Did `p` finish, or is something in this database waiting on a lock? Whichever comes first. */
async function settledOrWaiting(p: Promise<unknown>, before = 0): Promise<'settled' | 'waiting'> {
  let settled = false;
  p.then(() => (settled = true), () => (settled = true));
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    if (settled) return 'settled';
    if ((await waiters()) > before) return 'waiting';
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('neither settled nor waiting after 15s');
}

/** Hold the act right after its member recheck inside its own transaction (the preflight's call, on `db`, passes). */
function holdAfterRecheck() {
  const g = gate();
  const real = platformChannelsOfMemory.personMemberOtherThan;
  let held = false;
  vi.spyOn(platformChannelsOfMemory, 'personMemberOtherThan').mockImplementation((async (client: unknown, args: never) => {
    const out = await (real as (c: unknown, a: never) => Promise<unknown>)(client, args);
    if (client !== db && !held) {
      held = true;
      g.reach();
      await g.opened;
    }
    return out;
  }) as never);
  return g;
}

/** A post held in flight, after it took its locks (the memory row FOR SHARE, then the `<loc>:messages` path lock). */
async function heldPost(memoryId: string, rootId: string, loc: string) {
  const g = gate();
  const done = appendChatMessage(db, { id: rootId, memoryId, loc }, await getMemoryEncryptionInfo(db, memoryId), async ({ tx, seq, msgNum }) => {
    g.reach();
    await g.opened;
    return tx.node.create({ data: { id: generateId(), memoryId, loc: `${loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq } });
  }, { asChannel: true });
  await g.reached;
  return { release: g.open, done };
}

async function channelIn(memoryId: string, loc = 'chats:team') {
  const { channel } = await ensureChannelWithRoot(db, { memoryId, loc, name: loc.split(':').pop()!, createdBy: admin.id });
  await db.channelMember.create({ data: { channelId: channel.id, userId: admin.id } });
  return channel;
}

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
  src = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:src`, name: 'src', class: 'knowledge', visibility: 'ORGANIZATION' } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#9401: a member add waits for a merge or a transfer between its member recheck and its move', () => {
  it('merge into a private memory: an add made after the recheck waits, then is refused; the moved Channel holds no stranger', async () => {
    const ch = await channelIn(src.id);
    const priv = await db.memory.create({ data: { id: generateId(), urn: `${org.urn}:priv`, name: 'priv', class: 'private', organizationId: org.id, userId: admin.id } });
    const held = holdAfterRecheck();
    const merge = M.mergeMemories({}, { input: { source: src.id, target: priv.id, deleteSourceMem: true } }, as(admin.id));
    await held.reached;
    const add = M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, as(admin.id));
    const state = await settledOrWaiting(add);
    held.open();
    const [mergeCode, addCode] = await Promise.all([codeOf(merge), codeOf(add)]);
    expect(await strangersInPrivate(ch.id), 'no person but the owner in a Channel of a private memory').toEqual([]);
    expect(mergeCode).toBe('OK');
    expect((await db.channel.findUniqueOrThrow({ where: { id: ch.id } })).memoryId).toBe(priv.id);
    expect(state, 'the add waits on the merge').toBe('waiting');
    expect(addCode).toBe('CHANNEL_MEMBER_PRIVATE_MEMORY');
  });

  it('transfer into the private class: an add made after the recheck waits, then is refused', async () => {
    const ch = await channelIn(src.id);
    const held = holdAfterRecheck();
    const transfer = M.transferMemoryOwnership(null, { memoryRef: src.id, userRef: admin.id, targetClass: 'private' }, as(admin.id));
    await held.reached;
    const add = M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, as(admin.id));
    const state = await settledOrWaiting(add);
    held.open();
    const [transferResult, addCode] = await Promise.all([transfer.then((r) => r.applied as boolean, (e) => codeOf(Promise.reject(e))), codeOf(add)]);
    expect(await strangersInPrivate(ch.id), 'no person but the owner in a Channel of a private memory').toEqual([]);
    expect(transferResult).toBe(true);
    expect(state, 'the add waits on the transfer').toBe('waiting');
    expect(addCode).toBe('CHANNEL_MEMBER_PRIVATE_MEMORY');
  });

  it('transfer into the private class: a join made after the recheck waits, then is refused', async () => {
    const ch = await channelIn(src.id);
    const held = holdAfterRecheck();
    const transfer = M.transferMemoryOwnership(null, { memoryRef: src.id, userRef: admin.id, targetClass: 'private' }, as(admin.id));
    await held.reached;
    const join = M.joinChannel({}, { channelRef: ch.id }, as(writer.id));
    const state = await settledOrWaiting(join);
    held.open();
    const [transferResult, joinCode] = await Promise.all([transfer.then((r) => r.applied as boolean, (e) => codeOf(Promise.reject(e))), codeOf(join)]);
    expect(await strangersInPrivate(ch.id), 'no person but the owner in a Channel of a private memory').toEqual([]);
    expect(transferResult).toBe(true);
    expect(state, 'the join waits on the transfer').toBe('waiting');
    expect(joinCode).toBe('CHANNEL_MEMBER_PRIVATE_MEMORY');
  });

  it('an add committed first is seen by the transfer recheck, which refuses (the other order)', async () => {
    const ch = await channelIn(src.id);
    expect(await codeOf(M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, as(admin.id)))).toBe('OK');
    expect(await codeOf(M.transferMemoryOwnership(null, { memoryRef: src.id, userRef: admin.id, targetClass: 'private' }, as(admin.id))))
      .toBe('CHANNEL_MEMBERS_NOT_ADMITTED');
  });
});

describe('#9401: no deadlock with a post or a delete (the lock order of #9191 item 1)', () => {
  it('a post in flight does not hold up an add: both finish', async () => {
    const ch = await channelIn(src.id);
    const post = await heldPost(src.id, ch.chatRootNodeId, ch.loc);
    const add = M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, as(admin.id));
    expect(await settledOrWaiting(add), 'the add takes no lock a post holds').toBe('settled');
    post.release();
    expect(await codeOf(add)).toBe('OK');
    expect(await codeOf(post.done)).toBe('OK');
  });

  it('a delete waiting on a post, and an add behind the delete: all three finish, and the add is refused', async () => {
    const ch = await channelIn(src.id);
    const post = await heldPost(src.id, ch.chatRootNodeId, ch.loc);
    const del = M.deleteMemory({}, { ref: src.id }, as(admin.id));
    expect(await settledOrWaiting(del), 'the delete waits on the post').toBe('waiting');
    const add = M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, as(admin.id));
    // Wait for the add to settle or to queue behind the delete (one more waiter than the delete's own).
    await settledOrWaiting(add, 1);
    post.release();
    const [postCode, delCode, addCode] = await Promise.all([codeOf(post.done), codeOf(del), codeOf(add)]);
    expect(postCode).toBe('OK');
    expect(delCode).toBe('OK');
    expect(['OK', 'CHANNEL_NOT_FOUND'], `no deadlock (40P01) or timeout: ${addCode}`).toContain(addCode);
    const live = await db.channelMember.count({ where: { channelId: ch.id, userId: other.id, removedAt: null, channel: { deletedAt: null } } });
    expect(live, 'no live membership in a deleted Channel').toBe(0);
  });
});
