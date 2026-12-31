import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { GraphQLError } from 'graphql';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import { deleteUserAccount } from '../../modules/auth/controller/operations/deleteUser.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { MEMBER_LOCK_TIMEOUT_MS, MEMBER_TX_MAX_WAIT_MS, MEMBER_TX_TIMEOUT_MS } from '../../modules/platform/lib/channelMembers.js';

// #9487 PR 1 (follow-ups of #9414): a member add that waits too long on a lock answers the retryable CHANNEL_MEMBER_BUSY and gives
// its connection back; an add that waited on an erasure answers USER_NOT_FOUND and writes no member row.

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const asUser = (id: string): Context => ({ workerCredential: null, db, userId: id, roles: [], clientId: `github:${id}` }) as Context;

let org: { id: string; urn: string };
let admin: { id: string };
let other: { id: string };
let mem: { id: string };

const holds: Array<() => void> = [];
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  holds.push(open);
  let reach!: () => void;
  const reached = new Promise<void>((r) => (reach = r));
  return { open, opened, reach, reached };
}

async function failureOf(p: Promise<unknown>): Promise<{ code: string; retryable?: unknown } | 'OK'> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    const x = (e as { extensions?: { code?: string; retryable?: unknown } }).extensions;
    return { code: String(x?.code ?? (e as Error).message), retryable: x?.retryable };
  }
}

/** The add's own backend is waiting on a lock (not any lock in the database). */
async function addIsWaitingOnALock(): Promise<boolean> {
  const [row] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query ILIKE '%FOR KEY SHARE%'`;
  return row!.n > 0;
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  const stop = Date.now() + 15_000;
  while (Date.now() < stop) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`never reached: ${what}`);
}

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'r9487', urn: `r9487-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 948701, githubUsername: `r9487-admin-${t}` } });
  other = await db.user.create({ data: { id: generateId(), githubId: 948702, githubUsername: `r9487-other-${t}` } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: other.id, role: 'CONTRIBUTOR' },
  ] });
  mem = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:m`, name: 'm', class: 'knowledge', visibility: 'ORGANIZATION' } });
});

afterEach(() => {
  for (const open of holds.splice(0)) open();
});

async function channel() {
  const { channel: ch } = await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:team', name: 'team', createdBy: admin.id });
  await db.channelMember.create({ data: { channelId: ch.id, userId: admin.id } });
  return ch;
}

describe('#9487 item 1: a long lock wait is a typed, retryable refusal', () => {
  it('the bounds are named and ordered: lock wait < connection wait < transaction', () => {
    expect(MEMBER_LOCK_TIMEOUT_MS).toBeLessThan(MEMBER_TX_MAX_WAIT_MS);
    expect(MEMBER_TX_MAX_WAIT_MS).toBeLessThan(MEMBER_TX_TIMEOUT_MS);
  });

  it('an add that waits on the memory row past the lock timeout answers CHANNEL_MEMBER_BUSY, retryable, and writes no row; once the lock is gone the retry succeeds', async () => {
    const ch = await channel();
    const g = gate();
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${mem.id} FOR UPDATE`;
      g.reach();
      await g.opened;
    }, { timeout: 60_000 });
    await g.reached;
    const started = Date.now();
    const add = failureOf(M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)));
    expect(await add).toEqual({ code: 'CHANNEL_MEMBER_BUSY', retryable: true });
    const waited = Date.now() - started;
    expect(waited, 'refused after about the lock timeout, not before it').toBeGreaterThanOrEqual(MEMBER_LOCK_TIMEOUT_MS - 500);
    expect(waited, 'and not after the transaction bound').toBeLessThan(MEMBER_LOCK_TIMEOUT_MS + 8_000);
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } })).toBe(0);
    g.open();
    await holder;
    expect(await failureOf(M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)))).toBe('OK');
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id, removedAt: null } })).toBe(1);
  }, 30_000);

  it('a join that waits on the memory row past the lock timeout answers the same code', async () => {
    const ch = await channel();
    const writer = await db.user.create({ data: { id: generateId(), githubId: 948703, githubUsername: `r9487-w-${Date.now()}` } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: writer.id, role: 'ADMIN' } });
    const g = gate();
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${mem.id} FOR UPDATE`;
      g.reach();
      await g.opened;
    }, { timeout: 60_000 });
    await g.reached;
    expect(await failureOf(M.joinChannel({}, { channelRef: ch.id }, asUser(writer.id)))).toEqual({ code: 'CHANNEL_MEMBER_BUSY', retryable: true });
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: writer.id } }), 'nothing was written').toBe(0);
    g.open();
    await holder;
  }, 30_000);

  it('the lock timeout is local to the add\'s transaction: a pooled connection used after it has the server default', async () => {
    const ch = await channel();
    await M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id));
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) seen.add((await db.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`)[0]!.lock_timeout);
    expect([...seen], 'no connection keeps the add\'s 5 s').toEqual(['0']);
  });

  it('the code reaches the caller through the error formatter with retryable true (the CHAT_TURN_BUSY precedent)', async () => {
    const ch = await channel();
    const g = gate();
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${mem.id} FOR UPDATE`;
      g.reach();
      await g.opened;
    }, { timeout: 60_000 });
    await g.reached;
    const error = await M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GraphQLError);
    const out = formatGraphQLError({ message: (error as Error).message, extensions: (error as GraphQLError).extensions }, error);
    expect(out.extensions).toMatchObject({ code: 'CHANNEL_MEMBER_BUSY', retryable: true });
    g.open();
    await holder;
  }, 30_000);
});

describe('#9487 items 2 and 3: an add that waited on an erasure writes no member row', () => {
  it('the REAL erasure takes a lock that conflicts with the add\'s FOR KEY SHARE (a plain soft delete would not), so an add in flight is never passed by it', async () => {
    const g = gate();
    const addLike = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${other.id} AND deleted_at IS NULL FOR KEY SHARE`;
      g.reach();
      await g.opened;
    }, { timeout: 30_000 });
    await g.reached;
    let erased = false;
    const erasure = deleteUserAccount(db, { targetUserId: other.id, actorUserId: other.id }).then(() => { erased = true; });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(erased, 'the erasure waits for the share').toBe(false);
    expect((await db.user.findUniqueOrThrow({ where: { id: other.id } })).deletedAt).toBeNull();
    g.open();
    await addLike;
    await erasure;
    expect((await db.user.findUniqueOrThrow({ where: { id: other.id } })).deletedAt).not.toBeNull();
  }, 30_000);

  it('the person is erased (their users row soft-deleted) while the add waits for it: USER_NOT_FOUND, no member row', async () => {
    const ch = await channel();
    const g = gate();
    const eraser = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${other.id} FOR UPDATE`;
      g.reach();
      await g.opened;
      await tx.user.update({ where: { id: other.id }, data: { deletedAt: new Date() } });
      await tx.orgMember.deleteMany({ where: { userId: other.id } });
    }, { timeout: 30_000 });
    await g.reached;
    const add = failureOf(M.addChannelMember({}, { channelRef: ch.id, userRef: other.id }, asUser(admin.id)));
    await until(addIsWaitingOnALock, 'the add waits on the person\'s row');
    g.open();
    await eraser;
    expect(await add).toEqual({ code: 'USER_NOT_FOUND', retryable: undefined });
    expect(await db.channelMember.count({ where: { channelId: ch.id, userId: other.id } }), 'no member row for the erased person').toBe(0);
  }, 30_000);
});
