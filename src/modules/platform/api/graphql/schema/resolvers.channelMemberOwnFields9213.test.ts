/**
 * #9213 (QALV, Holger 2026-12-28; hrn:node:hadronmemory.com:specs:cor:dmo:090:00): a member's read position
 * (`lastSeenSeq`) and `notify` are visible only on their own membership. Another reader, a writer to the host memory and
 * a cross-tenant caller see null on someone else's row, through the query and through every mutation that returns a
 * membership. A writer may still SET another member's notify; `canPost` and `active` stay visible.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const ChannelF = resolvers.Channel as any;
const MemberF = resolvers.ChannelMember as any;

type Row = { id: string };
let owner: Row, reader: Row, writer: Row, stranger: Row;
let app: Row, workerA: Row, pc: Row;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null }) as Context;
/** What a GraphQL execution returns for one field: the field resolver when there is one, else the row's own value. */
const field = async (name: 'notify' | 'lastSeenSeq', row: Record<string, unknown>, c: Context) =>
  MemberF[name] ? MemberF[name](row, {}, c) : row[name];
const view = async (row: Record<string, unknown>, c: Context) => ({ notify: await field('notify', row, c), lastSeenSeq: await field('lastSeenSeq', row, c) });
const members = async (who: Row) => {
  const ch = await db.channel.findUniqueOrThrow({ where: { id: pc.id } });
  return (await ChannelF.members(ch, { first: 50 }, ctx(who.id))).items as Record<string, unknown>[];
};
const rowOf = async (userId: string) => (await db.channelMember.findFirstOrThrow({ where: { channelId: pc.id, userId } })) as Record<string, unknown>;
const schema = buildSchema(typeDefs);
/** A real execution of the public schema: the nullability of the SDL and the field resolvers together (not the resolvers called by hand). */
const execute = (source: string, c: Context) => graphql({
  schema, source, contextValue: c,
  fieldResolver: (parent, args, context, info) => {
    const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
    const resolver = fields?.[info.fieldName];
    return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
  },
});
const NULLED = { notify: null, lastSeenSeq: null };

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const t = generateId().toLowerCase();
  const org = await db.organization.create({ data: { name: 'ofs', urn: `ofs-${t}.example` } });
  const user = (tag: string) => db.user.create({ data: { handle: `ofs-${tag}-${t}` } });
  [owner, reader, writer, stranger] = [await user('owner'), await user('reader'), await user('writer'), await user('stranger')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'CONTRIBUTOR' } });
  for (const u of [reader, writer]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'READER' } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Alpha', urn: `${org.urn}:alpha`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'ofs-app', urn: `${org.urn}:ofs-app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'admin' } });
  workerA = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada' } });
  const personal = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:notes`, name: 'notes', class: 'personal', userId: owner.id, visibility: null } });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: reader.id, grantorId: owner.id, role: 'reader' } });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: writer.id, grantorId: owner.id, role: 'writer' } });
  pc = (await ensureChannelWithRoot(db, { memoryId: personal.id, loc: 'chats:journal', name: 'chats:journal', createdBy: owner.id })).channel;
  await db.channel.update({ where: { id: pc.id }, data: { lastSeq: 9 } });
});

describe('#9213 Channel.members: a member read position and notify are the member\'s own', () => {
  beforeEach(async () => {
    // A person who can only read the host memory cannot join; a writer adds them (canPost false).
    await M.addChannelMember({}, { channelRef: pc.id, userRef: reader.id }, ctx(owner.id));
    await M.joinChannel({}, { channelRef: pc.id }, ctx(writer.id));
    await db.channelMember.updateMany({ where: { userId: reader.id }, data: { lastSeenSeq: 4, notify: 'MENTIONS' } });
  });

  it('the member sees both on their own row', async () => {
    const mine = (await members(reader)).find((m) => m.userId === reader.id)!;
    expect(await view(mine, ctx(reader.id))).toEqual({ notify: 'MENTIONS', lastSeenSeq: 4 });
  });

  it('another member sees null for both on someone else\'s row', async () => {
    const theirs = (await members(writer)).find((m) => m.userId === reader.id)!;
    expect(await view(theirs, ctx(writer.id))).toEqual(NULLED);
  });

  it('the host memory owner (a writer) sees null for both on a member\'s row, and both on their own', async () => {
    await M.joinChannel({}, { channelRef: pc.id }, ctx(owner.id));
    const rows = await members(owner);
    expect(await view(rows.find((m) => m.userId === reader.id)!, ctx(owner.id))).toEqual(NULLED);
    expect(await view(rows.find((m) => m.userId === owner.id)!, ctx(owner.id))).toMatchObject({ notify: 'ALL', lastSeenSeq: 9 });
  });

  it('canPost and active stay visible on another member\'s row', async () => {
    const theirs = (await members(writer)).find((m) => m.userId === reader.id)!;
    expect(theirs).toMatchObject({ canPost: false, active: true });
  });

  const handleOf = async (u: Row) => (await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle;
  const MEMBERS = (ref: string) => `{ channel(ref: "${ref}") { members(first: 50) { items { user { handle } notify lastSeenSeq canPost active } } } }`;

  it('executed through the schema: another member\'s row is null for both fields and keeps canPost and active; the caller\'s own row shows both', async () => {
    const r = await execute(MEMBERS(pc.id), ctx(writer.id));
    // The fields are nullable: a null on one row nulls neither the member nor the page (the old `!` would have).
    expect(r.errors).toBeUndefined();
    const [rh, wh] = [await handleOf(reader), await handleOf(writer)];
    const items = (r.data as any).channel.members.items as Array<{ user: { handle: string } }>;
    const by = (list: Array<{ user: { handle: string } }>, h: string) => list.find((m) => m.user.handle === h);
    expect(by(items, rh)).toEqual({ user: { handle: rh }, notify: null, lastSeenSeq: null, canPost: false, active: true });
    expect(by(items, wh)).toEqual({ user: { handle: wh }, notify: 'ALL', lastSeenSeq: 9, canPost: true, active: true });
    // And from the other side: the reader sees their own mark, and null on the writer's.
    const back = (await execute(MEMBERS(pc.id), ctx(reader.id))).data as any;
    expect(by(back.channel.members.items, rh)).toMatchObject({ notify: 'MENTIONS', lastSeenSeq: 4 });
    expect(by(back.channel.members.items, wh)).toMatchObject({ notify: null, lastSeenSeq: null });
  });

  it('an inactive member: the member sees both on their own inactive row, another member sees null, canPost and active stay visible', async () => {
    await db.channelMember.updateMany({ where: { userId: reader.id }, data: { active: false } });
    const theirs = (await members(writer)).find((m) => m.userId === reader.id)!;
    expect(theirs).toMatchObject({ active: false });
    expect(await view(theirs, ctx(writer.id))).toEqual(NULLED);
    const mine = (await members(reader)).find((m) => m.userId === reader.id)!;
    expect(await view(mine, ctx(reader.id))).toEqual({ notify: 'MENTIONS', lastSeenSeq: 4 });
    const r = await execute(MEMBERS(pc.id), ctx(writer.id));
    expect(r.errors).toBeUndefined();
    const rh = await handleOf(reader);
    expect((r.data as any).channel.members.items.find((m: any) => m.user.handle === rh)).toMatchObject({ active: false, notify: null, lastSeenSeq: null });
  });

  it('a cross-tenant caller who cannot read the host memory sees no membership at all', async () => {
    const ch = await db.channel.findUniqueOrThrow({ where: { id: pc.id } });
    await expect(ChannelF.members(ch, { first: 50 }, ctx(stranger.id))).rejects.toMatchObject({ extensions: { code: 'CHANNEL_NOT_FOUND' } });
    await expect(Q.myChannelMembership({}, { channelRef: pc.id }, ctx(stranger.id))).rejects.toMatchObject({ extensions: { code: 'CHANNEL_NOT_FOUND' } });
  });
});

describe('#9213 every mutation answer that returns a membership', () => {
  it('addChannelMember: the writer\'s answer shows null for the added person\'s fields', async () => {
    const row = await M.addChannelMember({}, { channelRef: pc.id, userRef: reader.id, notify: 'NONE' }, ctx(owner.id));
    expect(await view(row, ctx(owner.id))).toEqual(NULLED);
    expect(row).toMatchObject({ userId: reader.id });
  });

  it('addChannelMember for a Worker: the writer\'s answer shows null too', async () => {
    const row = await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id, notify: 'MENTIONS' }, ctx(owner.id));
    expect(await view(row, ctx(owner.id))).toEqual(NULLED);
  });

  it('addChannelMember of yourself: you see both on your own row', async () => {
    const row = await M.addChannelMember({}, { channelRef: pc.id, userRef: writer.id, notify: 'NONE' }, ctx(writer.id));
    expect(await view(row, ctx(writer.id))).toEqual({ notify: 'NONE', lastSeenSeq: 9 });
  });

  // Joining needs write access, so the joiner in these cases is the writer.
  it('joinChannel: the joiner sees both on their own row', async () => {
    const row = await M.joinChannel({}, { channelRef: pc.id }, ctx(writer.id));
    expect(await view(row, ctx(writer.id))).toEqual({ notify: 'ALL', lastSeenSeq: 9 });
  });

  it('updateChannelMember by a writer SETS another member\'s notify but the answer shows null', async () => {
    const mine = await M.joinChannel({}, { channelRef: pc.id }, ctx(writer.id));
    const row = await M.updateChannelMember({}, { memberId: mine.id, notify: 'NONE' }, ctx(owner.id));
    expect(await view(row, ctx(owner.id))).toEqual(NULLED);
    expect((await db.channelMember.findUniqueOrThrow({ where: { id: mine.id } })).notify).toBe('NONE');
    // The member then sees what was set on their own row.
    expect(await view(await rowOf(writer.id), ctx(writer.id))).toMatchObject({ notify: 'NONE' });
  });

  it('updateChannelMember by the member: the answer shows their own fields', async () => {
    const mine = await M.joinChannel({}, { channelRef: pc.id }, ctx(writer.id));
    const row = await M.updateChannelMember({}, { memberId: mine.id, notify: 'MENTIONS' }, ctx(writer.id));
    expect(await view(row, ctx(writer.id))).toEqual({ notify: 'MENTIONS', lastSeenSeq: 9 });
  });

  it('myChannelMembership and myChannels return the caller\'s own rows with both fields', async () => {
    await M.joinChannel({}, { channelRef: pc.id }, ctx(writer.id));
    const mine = await Q.myChannelMembership({}, { channelRef: pc.id }, ctx(writer.id));
    expect(await view(mine, ctx(writer.id))).toEqual({ notify: 'ALL', lastSeenSeq: 9 });
    const page = await Q.myChannels({}, {}, ctx(writer.id));
    expect(await view(page.items[0], ctx(writer.id))).toEqual({ notify: 'ALL', lastSeenSeq: 9 });
  });

  it('a Worker\'s own row is the Worker\'s: its holder reading it sees null, the Worker caller sees both', async () => {
    const row = await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(owner.id));
    expect(await view(row, ctx(owner.id))).toEqual(NULLED);
    const asWorker = { ...ctx(owner.id), workerCredential: { id: generateId(), sessionId: generateId(), workerId: workerA.id } } as unknown as Context;
    expect(await view(row, asWorker)).toEqual({ notify: 'ALL', lastSeenSeq: 9 });
  });

  const otherWorker = async () => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: (await db.worker.findUniqueOrThrow({ where: { id: workerA.id } })).agentId, name: 'Bo', slug: 'bo' } });
  const asWorkerCredential = (workerId: string) => ({ ...ctx(owner.id), workerCredential: { id: generateId(), sessionId: generateId(), workerId } }) as unknown as Context;

  describe('Worker callers and rows', () => {
    let rowA: Record<string, unknown>, rowB: Record<string, unknown>;
    beforeEach(async () => {
      const other = await otherWorker();
      rowA = await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(owner.id));
      rowB = await M.addChannelMember({}, { channelRef: pc.id, workerRef: other.id, notify: 'NONE' }, ctx(owner.id));
    });

    it('a Worker caller sees both fields on its own row', async () => {
      expect(await view(rowA, asWorkerCredential(workerA.id))).toEqual({ notify: 'ALL', lastSeenSeq: 9 });
    });

    it('a Worker caller sees null for both fields on another Worker\'s row', async () => {
      expect(await view(rowB, asWorkerCredential(workerA.id))).toEqual(NULLED);
    });

    it('a caller with no identity sees null for both fields on a Worker\'s row', async () => {
      expect(await view(rowA, ctx(undefined))).toEqual(NULLED);
    });

    // #9286: the other way a request becomes a Worker's: a session bound to a Worker, with no worker credential on the request.
    describe('a request inside a session bound to a Worker (no workerCredential)', () => {
      const inSession = (sessionId: string) => ({ db, userId: owner.id, roles: ['READER'], workerCredential: null, sessionId }) as unknown as Context;
      let sessionA: string;
      beforeEach(async () => {
        sessionA = generateId();
        const agentId = (await db.worker.findUniqueOrThrow({ where: { id: workerA.id } })).agentId;
        await db.session.create({ data: { id: sessionA, appId: app.id, agentId, workerId: workerA.id, userId: owner.id } });
      });

      it('sees both fields on the bound Worker\'s own row', async () => {
        expect(await view(rowA, inSession(sessionA))).toEqual({ notify: 'ALL', lastSeenSeq: 9 });
      });

      it('sees null for both fields on another Worker\'s row', async () => {
        expect(await view(rowB, inSession(sessionA))).toEqual(NULLED);
      });

      it('a session bound to no Worker is judged as the person: null on a Worker\'s row, both fields on the person\'s own row', async () => {
        const plain = generateId();
        await db.session.create({ data: { id: plain, appId: app.id, userId: owner.id } });
        expect(await view(rowA, inSession(plain))).toEqual(NULLED);
        // The person's own row: a plain session answered as a Worker would lose it (#9519, P3a of #9480).
        const own = await M.addChannelMember({}, { channelRef: pc.id, userRef: owner.id }, ctx(owner.id));
        expect(await view(own, inSession(plain))).toEqual({ notify: 'ALL', lastSeenSeq: 9 });
      });
    });
  });
});
