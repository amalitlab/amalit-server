/**
 * #6561 (hrn:node:hadronmemory.com:specs:cor:dmo:060:08, Decided): a memory share may carry an end time, judged at READ time on
 * every door that honors a share, against the database clock, with no job. Ruled (QLH = A): the owner still lists a lapsed
 * share, marked ended, and may renew or delete it; the grantee sees nothing, the same as after a revoke.
 *
 * The GraphQL doors live here (1 the record and content gate, 2 the accessible set, 3 the shared-with-me list, 7 the warning's reader
 * count) with the share mutations; the MCP, effectiveAccess and personal-App-key doors are in the platform folder's
 * `memoryShareEndTime6561.test.ts`. Every "after T" below moves the row's end time into the past with SQL: no sweep runs.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds } from './resolvers.helpers.js';
import { granteeShareAccess } from '../../../lib/auth/granteeShareAccess.js';
import { newWarningScope, taskMemoryCoversTargetReaders } from './resolvers.memoryConfigWarnings.js';


const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const Mem = resolvers.Memory as any;
const Share = resolvers.MemoryShare as any;

let ada: { id: string };
let ben: { id: string };
let P: { id: string; urn: string };

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });
const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

/** The database clock moves past the share's end: what "after T" means here. No sweep, no job. */
async function lapse(memoryId = P.id, granteeId = ben.id) {
  await db.$executeRaw`UPDATE memory_shares SET ends_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE memory_id = ${memoryId} AND grantee_id = ${granteeId}`;
}
async function personal(ownerId: string, name: string) {
  return db.memory.create({
    data: { id: generateId(), urn: `${name}-${generateId().slice(-8)}`, name, class: 'personal', userId: ownerId, ownerUserId: ownerId },
    select: { id: true, urn: true },
  });
}
const shareTo = (memoryId: string, role: 'reader' | 'writer', endsAt: Date | null) =>
  db.memoryShare.create({ data: { memoryId, granteeId: ben.id, grantorId: ada.id, role, endsAt } });

beforeEach(async () => {
  await cleanDb(db);
  ada = await db.user.create({ data: { id: generateId(), githubId: 656101, githubUsername: 'ada6561', handle: 'ada6561' } });
  ben = await db.user.create({ data: { id: generateId(), githubId: 656102, githubUsername: 'ben6561', handle: 'ben6561' } });
  P = await personal(ada.id, 'p6561');
  await db.node.create({ data: { id: generateId(), memoryId: P.id, loc: 'probe', name: 'probe', content: 'sentinel6561' } });
});

describe('#6561 doors 1-3: a share past its end time admits nobody, and says nothing about itself', () => {
  it('1 before T Ben reads P, node and search; after T every answer is as for a memory he was never given', async () => {
    await shareTo(P.id, 'reader', hours(1));
    expect((await Q.memory(null, { ref: P.id }, ctx(ben.id)))?.id).toBe(P.id);
    expect((await Q.node(null, { ref: 'probe', memoryRef: P.id }, ctx(ben.id)))?.content).toBe('sentinel6561');
    const find = () => Q.findNodes({}, { query: 'sentinel6561', mode: 'keyword', limit: 10 }, ctx(ben.id));
    expect((await find()).hits.length).toBeGreaterThan(0);

    await lapse();
    const never = await personal(ada.id, 'never6561'); // a memory Ben was never given: the reference answers
    await db.node.create({ data: { id: generateId(), memoryId: never.id, loc: 'probe', name: 'probe', content: 'sentinel6561' } });
    expect(await Q.memory(null, { ref: P.id }, ctx(ben.id))).toEqual(await Q.memory(null, { ref: never.id }, ctx(ben.id)));
    expect(await Q.memory(null, { ref: P.id }, ctx(ben.id))).toBeNull();
    expect(await Q.node(null, { ref: 'probe', memoryRef: P.id }, ctx(ben.id)).catch((e: Error) => e.message))
      .toEqual(await Q.node(null, { ref: 'probe', memoryRef: never.id }, ctx(ben.id)).catch((e: Error) => e.message));
    expect((await Q.node(null, { ref: 'probe', memoryRef: P.id }, ctx(ben.id)).catch(() => null))?.content).toBeUndefined();
    expect((await find()).hits).toEqual([]);
  });

  it('2 a writer writes before T; after T the write is refused as for a stranger', async () => {
    await shareTo(P.id, 'writer', hours(1));
    const create = (loc: string) => M.createNode(null, { input: { memoryRef: P.id, loc, name: loc } }, ctx(ben.id));
    await expect(create('before')).resolves.toBeTruthy();
    await lapse();
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 656103, githubUsername: 'sam6561', handle: 'sam6561' } });
    const asStranger = await M.createNode(null, { input: { memoryRef: P.id, loc: 'x', name: 'x' } }, ctx(stranger.id)).catch((e: Error) => e.message);
    expect(typeof asStranger).toBe('string');
    await expect(create('after')).rejects.toThrow(asStranger as string);
    expect(await db.node.count({ where: { memoryId: P.id, loc: 'after' } })).toBe(0);
  });

  it('door 1: granteeShareAccess (read and write) is false after T and true before', async () => {
    await shareTo(P.id, 'writer', hours(1));
    const mem = { id: P.id, class: 'personal', organizationId: null, userMemoryOfAgentId: null };
    expect(await granteeShareAccess(db, ben.id, mem)).toBe(true);
    expect(await granteeShareAccess(db, ben.id, mem, { requireWrite: true })).toBe(true);
    await lapse();
    expect(await granteeShareAccess(db, ben.id, mem)).toBe(false);
    expect(await granteeShareAccess(db, ben.id, mem, { requireWrite: true })).toBe(false);
  });

  it('door 2: the accessible set (getAccessibleMemoryIds) drops P after T', async () => {
    await shareTo(P.id, 'reader', hours(1));
    expect(await getAccessibleMemoryIds(ctx(ben.id), P.id)).toContain(P.id);
    await lapse();
    expect(await getAccessibleMemoryIds(ctx(ben.id), P.id)).not.toContain(P.id);
  });

  it('door 3: memories(sharedWithMe) stops listing P after T', async () => {
    await shareTo(P.id, 'reader', hours(1));
    const ids = async (filter?: object) => (await Q.memories(null, filter ? { filter } : {}, ctx(ben.id))).items.map((m: { id: string }) => m.id);
    expect(await ids({ sharedWithMe: true })).toContain(P.id);
    await lapse();
    expect(await ids({ sharedWithMe: true })).not.toContain(P.id);
    expect((await Q.memories(null, { filter: { sharedWithMe: true } }, ctx(ben.id))).total).toBe(0);
  });

  it('door 3b (F2): the live-share filter also narrows the caller\'s OWN memories (ownedByMe + sharedWithMe)', async () => {
    const own = await personal(ben.id, 'own6561');
    await shareTo(own.id, 'reader', hours(1));
    const ids = async () => (await Q.memories(null, { filter: { ownedByMe: true, sharedWithMe: true } }, ctx(ben.id))).items.map((m: { id: string }) => m.id);
    expect(await ids()).toEqual([own.id]);
    await lapse(own.id);
    expect(await ids()).toEqual([]);
  });

  it('3 no job: nothing but the clock changed between before and after; the row is still there', async () => {
    await shareTo(P.id, 'reader', hours(1));
    await lapse();
    expect(await db.memoryShare.count({ where: { memoryId: P.id, granteeId: ben.id } })).toBe(1);
    expect(await Q.memory(null, { ref: P.id }, ctx(ben.id))).toBeNull();
  });

  it('5 controls: a share with no end time, and one ending later, behave as today on every door', async () => {
    const other = await personal(ada.id, 'open6561');
    await db.memoryShare.create({ data: { memoryId: other.id, granteeId: ben.id, grantorId: ada.id, role: 'reader' } });
    await shareTo(P.id, 'reader', hours(1));
    const ids = (await Q.memories(null, { filter: { sharedWithMe: true } }, ctx(ben.id))).items.map((m: { id: string }) => m.id);
    expect(ids.sort()).toEqual([P.id, other.id].sort());
    expect((await Q.memory(null, { ref: other.id }, ctx(ben.id)))?.id).toBe(other.id);
    expect(await getAccessibleMemoryIds(ctx(ben.id), other.id)).toContain(other.id);
  });
});

describe('#6561 door 7: the warning that counts a memory\'s readers ignores an ended share', () => {
  it('a live share makes Ben a reader the task memory may not cover; an ended one does not', async () => {
    const task = await personal(ada.id, 'task6561');
    await shareTo(P.id, 'reader', hours(1));
    expect(await taskMemoryCoversTargetReaders(db, newWarningScope(), P.id, task.id)).toBe(false);
    await lapse();
    expect(await taskMemoryCoversTargetReaders(db, newWarningScope(), P.id, task.id)).toBe(true);
  });
});

describe('#6561 the owner still sees an ended share, marked ended; the grantee sees none (QLH = A)', () => {
  it('after T Memory.shares lists it with its end time and ended: true; Ben has myShare null', async () => {
    const row = await shareTo(P.id, 'reader', hours(1));
    const before = await Mem.shares({ id: P.id, class: 'personal', userId: ada.id }, {}, ctx(ada.id));
    expect(before).toHaveLength(1);
    expect(await Share.ended(before[0], {}, ctx(ada.id))).toBe(false);
    expect((await Mem.myShare({ id: P.id }, {}, ctx(ben.id)))?.granteeId).toBe(ben.id);

    await lapse();
    const after = await Mem.shares({ id: P.id, class: 'personal', userId: ada.id }, {}, ctx(ada.id));
    expect(after).toHaveLength(1);
    expect(after[0].granteeId).toBe(row.granteeId);
    expect(after[0].endsAt).toBeInstanceOf(Date);
    expect(await Share.ended(after[0], {}, ctx(ada.id))).toBe(true);
    expect(await Mem.myShare({ id: P.id }, {}, ctx(ben.id))).toBeNull();
    expect(await Mem.shares({ id: P.id, class: 'personal', userId: ada.id }, {}, ctx(ben.id))).toEqual([]);
  });

  it('the owner renews a lapsed share with a new future end time, and Ben reads P again; the share never carried a memory of the lapse', async () => {
    await shareTo(P.id, 'reader', hours(1));
    await lapse();
    expect(await Q.memory(null, { ref: P.id }, ctx(ben.id))).toBeNull();
    const { memoryShare } = await M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: ben.id, role: 'reader', endsAt: hours(24) }, ctx(ada.id));
    expect(memoryShare.endsAt.getTime()).toBeGreaterThan(Date.now());
    expect((await Q.memory(null, { ref: P.id }, ctx(ben.id)))?.id).toBe(P.id);
    expect(await Share.ended(memoryShare, {}, ctx(ada.id))).toBe(false);
  });

  it('the owner may clear the end time of a lapsed share (explicit null), and re-calling with the role alone leaves it as it is', async () => {
    await shareTo(P.id, 'reader', hours(1));
    await lapse();
    await M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: ben.id, role: 'writer' }, ctx(ada.id));
    expect((await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } })).endsAt).not.toBeNull();
    expect(await Q.memory(null, { ref: P.id }, ctx(ben.id))).toBeNull();
    await M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: ben.id, role: 'writer', endsAt: null }, ctx(ada.id));
    expect((await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } })).endsAt).toBeNull();
    expect((await Q.memory(null, { ref: P.id }, ctx(ben.id)))?.id).toBe(P.id);
  });

  it('the owner deletes a lapsed share and it leaves her list; Ben may delete (leave) a lapsed share too', async () => {
    await shareTo(P.id, 'reader', hours(1));
    await lapse();
    await M.deleteMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id }, ctx(ada.id));
    expect(await Mem.shares({ id: P.id, class: 'personal', userId: ada.id }, {}, ctx(ada.id))).toEqual([]);
    await shareTo(P.id, 'reader', hours(1));
    await lapse();
    await M.deleteMemoryShare(null, { memoryRef: P.id }, ctx(ben.id));
    expect(await db.memoryShare.count({ where: { memoryId: P.id } })).toBe(0);
  });
});

describe('#6561 setting the end time', () => {
  it('createMemoryShare takes endsAt; a share created with one ends on the clock', async () => {
    const endsAt = hours(2);
    const { memoryShare } = await M.createMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id, role: 'reader', endsAt }, ctx(ada.id));
    expect(memoryShare.endsAt?.getTime()).toBe(endsAt.getTime());
    expect((await Q.memory(null, { ref: P.id }, ctx(ben.id)))?.id).toBe(P.id);
  });

  it('6 an end time at or before now is refused, coded, and nothing is written', async () => {
    for (const endsAt of [new Date(Date.now() - 1000), new Date()]) {
      await expect(M.createMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id, role: 'reader', endsAt }, ctx(ada.id)))
        .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' }, message: expect.stringMatching(/end time/i) });
    }
    expect(await db.memoryShare.count({ where: { memoryId: P.id } })).toBe(0);
    await shareTo(P.id, 'reader', null);
    await expect(M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: ben.id, role: 'reader', endsAt: new Date(Date.now() - 1000) }, ctx(ada.id)))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect((await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } })).endsAt).toBeNull();
  });

  it('on the upsert an omitted endsAt leaves an existing end time; an explicit null clears it', async () => {
    const endsAt = hours(5);
    await M.createMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id, role: 'reader', endsAt }, ctx(ada.id));
    const row = () => db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } });
    await M.createMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id, role: 'writer' }, ctx(ada.id));
    expect((await row()).endsAt?.getTime()).toBe(endsAt.getTime());
    await M.createMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id, role: 'writer', endsAt: null }, ctx(ada.id));
    expect((await row()).endsAt).toBeNull();
  });

  it('only the memory\'s principal sets or changes it: the grantee and a stranger are refused, the row is unchanged', async () => {
    await shareTo(P.id, 'reader', hours(1));
    const before = (await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } })).endsAt;
    for (const who of [ben.id, (await db.user.create({ data: { id: generateId(), githubId: 656104, githubUsername: 'zed6561', handle: 'zed6561' } })).id]) {
      await expect(M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: ben.id, role: 'reader', endsAt: hours(99) }, ctx(who)))
        .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      await expect(M.createMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id, role: 'reader', endsAt: hours(99) }, ctx(who)))
        .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
    expect((await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } })).endsAt).toEqual(before);
  });

  it('7 revoke still wins: deleting a share with a future end time removes it at once', async () => {
    await shareTo(P.id, 'reader', hours(48));
    await M.deleteMemoryShare(null, { memoryRef: P.id, granteeRef: ben.id }, ctx(ada.id));
    expect(await db.memoryShare.count({ where: { memoryId: P.id } })).toBe(0);
    expect(await Q.memory(null, { ref: P.id }, ctx(ben.id))).toBeNull();
  });
});

// QA P1 (Celine, c2977eb9): the DateTime scalar hands a resolver an ISO STRING, so an end time over the wire reached `.getTime()` as
// a string and answered INTERNAL_SERVER_ERROR. These run through the executable schema with a string variable, as a client sends it.
describe('#6561 endsAt as a client sends it (an ISO string through the schema)', () => {
  const schema = buildSchema(typeDefs);
  const run = (source: string, variableValues: Record<string, unknown>, userId: string): Promise<any> => graphql({
    schema, source, variableValues, contextValue: ctx(userId),
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const resolver = fields?.[info.fieldName];
      return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
  const CREATE = 'mutation($m: ID!, $g: ID!, $e: DateTime) { createMemoryShare(memoryRef: $m, granteeRef: $g, role: reader, endsAt: $e) { memoryShare { endsAt ended } } }';
  const UPDATE = 'mutation($m: ID!, $g: ID!, $e: DateTime) { updateMemoryShareRole(memoryRef: $m, granteeRef: $g, role: reader, endsAt: $e) { memoryShare { endsAt ended } } }';

  it('a future ISO string is stored, and read back as the same instant', async () => {
    const endsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const res = await run(CREATE, { m: P.id, g: ben.id, e: endsAt }, ada.id);
    expect(res.errors).toBeUndefined();
    expect(new Date(res.data!.createMemoryShare.memoryShare.endsAt).toISOString()).toBe(endsAt);
    expect(res.data!.createMemoryShare.memoryShare.ended).toBe(false);
    const renew = new Date(Date.now() + 5 * 3_600_000).toISOString();
    const upd = await run(UPDATE, { m: P.id, g: ben.id, e: renew }, ada.id);
    expect(upd.errors).toBeUndefined();
    expect(new Date(upd.data!.updateMemoryShareRole.memoryShare.endsAt).toISOString()).toBe(renew);
  });

  it('a past or present ISO string is refused BAD_USER_INPUT, not INTERNAL_SERVER_ERROR, and nothing is written', async () => {
    for (const e of [new Date(Date.now() - 60_000).toISOString(), new Date().toISOString()]) {
      const res = await run(CREATE, { m: P.id, g: ben.id, e }, ada.id);
      expect(res.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    }
    expect(await db.memoryShare.count({ where: { memoryId: P.id } })).toBe(0);
    await shareTo(P.id, 'reader', null);
    const upd = await run(UPDATE, { m: P.id, g: ben.id, e: new Date(Date.now() - 60_000).toISOString() }, ada.id);
    expect(upd.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
  });

  it('an unparseable value is refused as a client error, never INTERNAL_SERVER_ERROR, and nothing is written', async () => {
    const res = await run(CREATE, { m: P.id, g: ben.id, e: 'not a date' }, ada.id);
    expect(res.errors?.length).toBeGreaterThan(0);
    expect(res.errors?.[0]?.extensions?.code).not.toBe('INTERNAL_SERVER_ERROR');
    expect(await db.memoryShare.count({ where: { memoryId: P.id } })).toBe(0);
  });

  it('an explicit null over the wire clears the end time', async () => {
    await shareTo(P.id, 'reader', hours(3));
    const res = await run(UPDATE, { m: P.id, g: ben.id, e: null }, ada.id);
    expect(res.errors).toBeUndefined();
    expect(res.data!.updateMemoryShareRole.memoryShare.endsAt).toBeNull();
  });
});

// Blind P2/P3 (Andi): the end time is judged at the write, after any lock wait on the share row, and the owner's list reads the
// clock once for the whole list, not once per row.
describe('#6561 the end time is judged at the write, after a lock wait', () => {
  it('an end time that was in the future when the call started, and is past when the row lock frees, is refused and the row is unchanged', async () => {
    await shareTo(P.id, 'reader', null);
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT memory_id FROM memory_shares WHERE memory_id = ${P.id} AND grantee_id = ${ben.id} FOR UPDATE`;
      await new Promise((r) => setTimeout(r, 1500));
    });
    await new Promise((r) => setTimeout(r, 300)); // the holder has the row
    const call = M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: ben.id, role: 'writer', endsAt: new Date(Date.now() + 700) }, ctx(ada.id));
    await expect(call).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await holder;
    const row = await db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } });
    expect(row.role).toBe('reader');
    expect(row.endsAt).toBeNull();
  }, 30_000);

  it('Memory.shares answers `ended` for every row without a clock query per row', async () => {
    for (let i = 0; i < 4; i++) {
      const u = await db.user.create({ data: { id: generateId(), githubId: 656500 + i, githubUsername: `g${i}-6561`, handle: `g${i}-6561` } });
      await db.memoryShare.create({ data: { memoryId: P.id, granteeId: u.id, grantorId: ada.id, role: 'reader', endsAt: hours(1) } });
    }
    await db.$executeRaw`UPDATE memory_shares SET ends_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE memory_id = ${P.id}`;
    let raw = 0;
    const counted = new Proxy(db, { get: (t, k, r) => { if (k === '$queryRaw') raw++; return Reflect.get(t, k, r); } });
    const rows = await Mem.shares({ id: P.id, class: 'personal', userId: ada.id }, {}, { db: counted, userId: ada.id, roles: [] });
    const flags = await Promise.all(rows.map((r: any) => Share.ended(r, {}, { db: counted, userId: ada.id, roles: [] })));
    expect(flags).toEqual([true, true, true, true]);
    expect(raw).toBeLessThanOrEqual(1);
  });
});
