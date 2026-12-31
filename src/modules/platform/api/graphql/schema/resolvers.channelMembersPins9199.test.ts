/**
 * #9199 (the remainder): pins the findings the #9190 (#8888) seats deferred, tests only. Each test names, in a `Mutant:` comment, the line
 * it holds; the PR table lists the same mutants and how many tests each turns red. The row numbers are the rows of the #9199 comment of
 * 2026-12-28. The holder-path ask of that issue (a REAL worker-session credential adds its removed holder back) is #9216's, at
 * `resolvers.channelMembers8888.test.ts` 'the session adds its removed holder back, read mark kept'. Rows already pinned on main are not repeated here:
 * - `removedBy` cleared on restore: `resolvers.channelMembers8888.test.ts`, 'a person removed by someone else joins again, active, mark kept'.
 * - one worker-session test, one refusal: each worker-session test on main pins one refusal (8888 'a Worker never joins by itself',
 *   9212 'a Worker paused by a person cannot end the pause itself', 8890 'the seated Worker cannot leave').
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { MemoryClass, PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { endChannelMember } from '../../../lib/channelMembers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

type Row = { id: string };
type Page = { items: Row[]; endCursor: string | null; hasNextPage: boolean };
// What these tests read of a resolver's answer: a row's id, or a page. A resolver that is renamed or removed fails to compile here
// instead of calling `undefined` at run time (an `any` would let it through).
type Resolver = (parent: unknown, args: Record<string, unknown>, ctx: Context) => Promise<Row & Page>;
const Q = resolvers.Query as unknown as Record<'myChannels', Resolver>;
const M = resolvers.Mutation as unknown as Record<'joinChannel' | 'addChannelMember' | 'removeChannelMember' | 'updateChannelMember', Resolver>;
const ChannelF = resolvers.Channel as unknown as { members: (channel: unknown, args: { first?: number | null; after?: string | null }, ctx: Context) => Promise<Page> };

let org: { id: string; urn: string };
let owner: Row, reader: Row, writer: Row;
let app: Row, agent: Row;
let personal: Row, orgMem: Row;
let pc: Row, oc: Row;

const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], workerCredential: null, ...extra }) as Context;
const code = (p: Promise<unknown>, c: string) => expect(p).rejects.toMatchObject({ extensions: { code: c } });
const join = (who: Row, ch: Row = pc) => M.joinChannel({}, { channelRef: ch.id }, ctx(who.id));
const addReader = (ch: Row = pc, by: Row = owner) => M.addChannelMember({}, { channelRef: ch.id, userRef: reader.id }, ctx(by.id));
const rowOf = (id: string) => db.channelMember.findUniqueOrThrow({ where: { id } });
const membersOf = async (who: Row, args: { first?: number | null; after?: string | null }, ch: Row = pc) =>
  ChannelF.members(await db.channel.findUniqueOrThrow({ where: { id: ch.id } }), args, ctx(who.id));
const ids = (items: Row[]) => items.map((m) => m.id);

beforeEach(async () => {
  await cleanDb(db);
  const t = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'pin', urn: `pin-${t}.example` } });
  const user = (tag: string) => db.user.create({ data: { handle: `pin-${tag}-${t}` } });
  [owner, reader, writer] = [await user('owner'), await user('reader'), await user('writer')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'CONTRIBUTOR' } });
  for (const u of [reader, writer]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'READER' } });
  agent = await db.agent.create({ data: { organizationId: org.id, name: 'Alpha', urn: `${org.urn}:alpha`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'pin-app', urn: `${org.urn}:pin-app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'admin' } });
  const memory = (name: string, cls: MemoryClass, extra: Record<string, unknown> = {}) =>
    db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:${name}`, name, class: cls, ...extra } });
  personal = await memory('notes', 'personal', { userId: owner.id, visibility: null });
  orgMem = await memory('handbook', 'knowledge', { visibility: 'ORGANIZATION' });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: reader.id, grantorId: owner.id, role: 'reader' } });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: writer.id, grantorId: owner.id, role: 'writer' } });
  const channel = async (memoryId: string, loc: string) => (await ensureChannelWithRoot(db, { memoryId, loc, name: loc, createdBy: owner.id })).channel;
  pc = await channel(personal.id, 'chats:journal');
  oc = await channel(orgMem.id, 'chats:hall');
});

describe('#9199 a removed row is not ended again (row 1)', () => {
  // The writer's row, removed once by the owner; `first` is what that first removal left.
  const removedRow = async () => {
    const row = await join(writer);
    await M.removeChannelMember({}, { memberId: row.id }, ctx(owner.id));
    const first = await rowOf(row.id);
    expect(first).toMatchObject({ removedBy: owner.id });
    expect(first.removedAt).not.toBeNull();
    return { row, first };
  };

  // Mutant: `gateMember` without `|| row.removedAt` (resolvers.channelMembers.ts).
  it('a reader who may not write is answered NOT_FOUND on a removed row, and FORBIDDEN on a live row of another member (the control)', async () => {
    const { row } = await removedRow();
    const live = await join(owner);
    // The control: the same reader, the same two doors, on a row that is live. This reader may not write, so it is FORBIDDEN here,
    // which is what makes the NOT_FOUND below the removed-row check answering before the write gate and not a reader who cannot write.
    await code(M.removeChannelMember({}, { memberId: live.id }, ctx(reader.id)), 'FORBIDDEN');
    await code(M.updateChannelMember({}, { memberId: live.id, notify: 'NONE' }, ctx(reader.id)), 'FORBIDDEN');
    await code(M.removeChannelMember({}, { memberId: row.id }, ctx(reader.id)), 'NOT_FOUND');
    await code(M.updateChannelMember({}, { memberId: row.id, notify: 'NONE' }, ctx(reader.id)), 'NOT_FOUND');
  });

  // No mutant of its own: under the `gateMember` mutant the reader test above is the one that goes red. This test pins the owner's answer and
  // that the first removal's stamps stand.
  it('the owner, who may write, meets the same NOT_FOUND on a removed row, and the first removal stands', async () => {
    const { row, first } = await removedRow();
    await code(M.removeChannelMember({}, { memberId: row.id }, ctx(owner.id)), 'NOT_FOUND');
    expect(await rowOf(row.id)).toMatchObject({ removedBy: owner.id, removedAt: first.removedAt });
  });

  // Mutant: `endChannelMember` without `removedAt: null` in its where (lib/channelMembers.ts).
  it('a second end of a removed row changes nothing and says so (endChannelMember)', async () => {
    const { row, first } = await removedRow();
    const removedByWriter = writer.id; // endChannelMember(db, memberId, removedBy): a second remover whose stamp must not land
    expect(await endChannelMember(db, row.id, removedByWriter)).toBe(false);
    const after = await rowOf(row.id);
    expect(after.removedBy).toBe(owner.id);
    expect(after.removedAt).toEqual(first.removedAt);
  });
});

describe('#9199 a new row carries the Channel\'s incarnation, and a restored read-mark row takes it too (row 3)', () => {
  beforeEach(async () => {
    await db.channel.update({ where: { id: pc.id }, data: { incarnation: 3, lastSeq: 9 } });
  });

  // Mutant: `createMember` without `channelIncarnation: head.incarnation`.
  it('a join, an add of a person and an add of a Worker each start at the head under incarnation 3', async () => {
    expect(await join(writer)).toMatchObject({ lastSeenSeq: 9, channelIncarnation: 3 });
    expect(await addReader()).toMatchObject({ lastSeenSeq: 9, channelIncarnation: 3 });
    const w = await db.worker.create({ data: { appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', ...WORKER_SIGNATURE_DEFAULTS } });
    expect(await M.addChannelMember({}, { channelRef: pc.id, workerRef: w.id }, ctx(owner.id))).toMatchObject({ lastSeenSeq: 9, channelIncarnation: 3 });
  });

  // Mutant: `restore` without `channelIncarnation: head.incarnation` in the read-mark branch.
  it('an add that meets a removed row only a read mark made starts it at the head under incarnation 3', async () => {
    // A real read mark (a delivery or a read) makes a row with no `addedBy`; the test writes one that was then removed, with no remover.
    const mark = await db.channelMember.create({ data: { channelId: pc.id, userId: writer.id, lastSeenSeq: 1, removedAt: new Date() } });
    expect(await M.addChannelMember({}, { channelRef: pc.id, userRef: writer.id }, ctx(owner.id))).toMatchObject({
      id: mark.id, removedAt: null, lastSeenSeq: 9, channelIncarnation: 3,
    });
  });
});

// The rows below come back oldest first by `createdAt`: each join is its own statement, so the order is the order of the calls.
describe('#9199 myChannels (row 4)', () => {
  // Mutants: no `memory: { appId }` filter; a bad `appRef` rethrown instead of answering the empty page.
  it('appRef narrows to the Channels of that App\'s memories, and a ref that names no App answers an empty page', async () => {
    const host = await db.memory.create({ data: { organizationId: org.id, appId: app.id, urn: `${org.urn}:appmem`, name: 'appmem', class: 'app' } });
    const ac = (await ensureChannelWithRoot(db, { memoryId: host.id, loc: 'chats:desk', name: 'desk', createdBy: owner.id })).channel;
    const mine = [await join(owner, pc), await join(owner, ac)];
    expect(ids((await Q.myChannels({}, {}, ctx(owner.id))).items)).toEqual(ids(mine));
    expect(ids((await Q.myChannels({}, { appRef: app.id }, ctx(owner.id))).items)).toEqual([mine[1]!.id]);
    expect(await Q.myChannels({}, { appRef: `${org.urn}:no-such-app` }, ctx(owner.id))).toEqual({ items: [], endCursor: null, hasNextPage: false });
  });

  // Mutant: `channel: { deletedAt: null, ...}` without `deletedAt: null`.
  it('leaves out the rows of a deleted Channel before it counts the page: first 1 still returns the live row', async () => {
    await join(owner, pc);
    const live = await join(owner, oc);
    await db.channel.update({ where: { id: pc.id }, data: { deletedAt: new Date() } });
    const page = await Q.myChannels({}, { first: 1 }, ctx(owner.id));
    expect(ids(page.items)).toEqual([live.id]);
    expect(page.hasNextPage).toBe(false);
    expect(page.endCursor).toBe(live.id);
  });

  // Mutants: `myChannels` returning `endCursor` from the kept items; returning `hasNextPage` only when items are kept.
  it('a row the read gate drops still moves the page on: hasNextPage and endCursor follow the rows read, and the next page holds the readable row', async () => {
    const hidden = await addReader(pc);
    const shown = await addReader(oc);
    // The row stays; the share it relied on goes, so the per-row read gate drops it and nothing earlier does.
    await db.memoryShare.deleteMany({ where: { memoryId: personal.id, granteeId: reader.id } });
    const p1 = await Q.myChannels({}, { first: 1 }, ctx(reader.id));
    expect(p1.items).toEqual([]);
    expect(p1.hasNextPage).toBe(true);
    expect(p1.endCursor).toBe(hidden.id);
    const p2 = await Q.myChannels({}, { first: 1, after: p1.endCursor }, ctx(reader.id));
    expect(ids(p2.items)).toEqual([shown.id]);
    expect(p2.hasNextPage).toBe(false);
    expect(p2.endCursor).toBe(shown.id);
  });
});

describe('#9199 the page size: MAX_PAGE and first 0 (row 5)', () => {
  const EMPTY = { items: [], endCursor: null, hasNextPage: false };

  beforeEach(async () => {
    // 205 members of one Channel, made straight in the table (the doors are not what is under test).
    const userIds = Array.from({ length: 205 }, () => generateId());
    const t = generateId().toLowerCase();
    await db.user.createMany({ data: userIds.map((id, i) => ({ id, handle: `pin-crowd-${i}-${t}` })) });
    await db.channelMember.createMany({ data: userIds.map((userId) => ({ channelId: pc.id, userId })) });
  });

  // Mutants: no `take === 0` return; no `Math.max(0, ...)` floor.
  it('Channel.members: first 0 and a negative first answer an empty page though rows exist', async () => {
    expect(await membersOf(owner, { first: 0 })).toEqual(EMPTY);
    expect(await membersOf(owner, { first: -3 })).toEqual(EMPTY);
  });

  // Mutants: MAX_PAGE 500 or 100; the default 50 changed to 100.
  it('Channel.members: no first answers 50, and a first of 1000 answers MAX_PAGE (200) with hasNextPage true', async () => {
    const dflt = await membersOf(owner, {});
    expect(dflt.items).toHaveLength(50);
    expect(dflt.hasNextPage).toBe(true);
    const big = await membersOf(owner, { first: 1000 });
    expect(big.items).toHaveLength(200);
    expect(big.hasNextPage).toBe(true);
    expect(big.endCursor).toBe(big.items[199].id);
  });

  it('myChannels: first 0 and a negative first answer an empty page though the caller has a row', async () => {
    await join(owner, pc);
    expect(await Q.myChannels({}, { first: 0 }, ctx(owner.id))).toEqual(EMPTY);
    expect(await Q.myChannels({}, { first: -1 }, ctx(owner.id))).toEqual(EMPTY);
    expect((await Q.myChannels({}, { first: 1 }, ctx(owner.id))).items).toHaveLength(1);
  });
});

describe('#9199 Channel.members pages by cursor (row 6)', () => {
  // The Channel is made by `ensureChannelWithRoot`, which makes no member row; every row of the page is made here.
  // Mutants: no `skip: 1` after the cursor; `rows.length >= take` for `hasNextPage`; `removedAt: null` dropped from the page's where.
  it('a cursor continues after its row, a short last page says hasNextPage false, a page past the end is empty, and a removed row is never listed', async () => {
    const t = generateId().toLowerCase();
    const extra = await Promise.all([1, 2].map((n) => db.user.create({ data: { handle: `pin-more-${n}-${t}` } })));
    const people = [owner, writer, reader, ...extra];
    const base = Date.now() - 60_000;
    const made: Row[] = [];
    for (const [i, p] of people.entries()) {
      made.push(await db.channelMember.create({ data: { channelId: pc.id, userId: p.id, createdAt: new Date(base + i * 1000) } }));
    }
    // One removed row between the live ones: it is in no page.
    const removed = await db.user.create({ data: { handle: `pin-gone-${t}` } });
    await db.channelMember.create({ data: { channelId: pc.id, userId: removed.id, createdAt: new Date(base + 2500), removedAt: new Date(), removedBy: owner.id } });
    const p1 = await membersOf(owner, { first: 2 });
    expect(ids(p1.items)).toEqual([made[0]!.id, made[1]!.id]);
    expect(p1.hasNextPage).toBe(true);
    expect(p1.endCursor).toBe(made[1]!.id);
    const p2 = await membersOf(owner, { first: 2, after: p1.endCursor });
    expect(ids(p2.items)).toEqual([made[2]!.id, made[3]!.id]);
    expect(p2.hasNextPage).toBe(true);
    const p3 = await membersOf(owner, { first: 2, after: p2.endCursor });
    expect(ids(p3.items)).toEqual([made[4]!.id]);
    expect(p3.hasNextPage).toBe(false);
    expect(p3.endCursor).toBe(made[4]!.id);
    const p4 = await membersOf(owner, { first: 2, after: p3.endCursor });
    expect(p4).toEqual({ items: [], endCursor: null, hasNextPage: false });
  });
});

describe('#9199 addChannelMember separates a database fault from a ref that names nobody (row 7)', () => {
  // Counted per test: reset before each one, so a second test here or a retry reads its own count.
  let fired: number;
  beforeEach(() => { fired = 0; });
  type UserFindFirst = PrismaClient['user']['findFirst'];
  const bound = (target: object, prop: string | symbol): unknown => {
    const v: unknown = Reflect.get(target, prop);
    return typeof v === 'function' ? v.bind(target) : v;
  };
  /** A client whose `user.findFirst` of the id-only select for `target` fails as a driver would, and nothing else does. */
  const failingUserLookup = (target: string): typeof db => {
    const findFirst = (u: PrismaClient['user']) => (args?: Parameters<UserFindFirst>[0]) =>
      (args?.where as { id?: string } | undefined)?.id === target && args?.select && Object.keys(args.select).join() === 'id'
        ? (fired += 1, Promise.reject(new Error('connection reset by the database')))
        : u.findFirst(args);
    return new Proxy(db, {
      get: (t, prop) => prop === 'user'
        ? new Proxy(t.user, { get: (u, m) => (m === 'findFirst' ? findFirst(u) : bound(u, m)) })
        : bound(t, prop),
    });
  };

  // Mutant: the `catch` in `addChannelMember` without `throw e` for a fault (every error becomes USER_NOT_FOUND).
  it('a fault from resolveUserRef propagates as itself, and no row is made; a ref that names nobody is USER_NOT_FOUND', async () => {
    const faulty = { ...ctx(owner.id), db: failingUserLookup(writer.id) } as Context;
    await expect(M.addChannelMember({}, { channelRef: pc.id, userRef: writer.id }, faulty)).rejects.toThrow('connection reset by the database');
    expect(fired).toBe(1); // the stub is what failed, and exactly once
    expect(await db.channelMember.count({ where: { userId: writer.id } })).toBe(0);
    await code(M.addChannelMember({}, { channelRef: pc.id, userRef: generateId() }, ctx(owner.id)), 'USER_NOT_FOUND');
  });
});
