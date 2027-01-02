/**
 * #8886 (#6382 piece 2, slice C3a): the read mark moves onto the Channel member row. Plan:
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge, B1 and B6, with Vera's Spec FIT on the issue.
 *
 * Until C8 both homes are written: `channel_read_states` as a backup for a rollback, and `channel_members` (the same four mark
 * columns, B6) which every reader reads and nothing else does. The member row is made from the old home by ONE function,
 * `channel_member_mark_from_read_state`, which a trigger on the old table calls for every write and the migration calls for every
 * row already there, so no writer can write the one home and not the other (B1 "in the same transaction").
 *
 * An Agent-in-App cursor (one row in production) goes to the member row of that Agent's first non-retired Worker in the App: the
 * higher mark wins, a mark never moves back, and an Agent with no such Worker is dropped (the dry run lists it). Built as the
 * plan's rule, Proposed, for Holger to confirm (Vera's FIT item 1).
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from './dueWakes.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { advanceReadState, readStateIncarnations, readStatesFor, stampChannelCheck, stampChannelResponse } from '../../../platform/lib/channelReadState.js';
import { loadWorkerCheckStatuses } from '../../../platform/lib/workerCheckStatus.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let agentId: string;
let manager: { id: string };
let kit: { id: string };
let rook: { id: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let n = 0;

async function say(body: string, data: Record<string, unknown> = {}) {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  return appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: body, data: { authorName: 'Ada', mentions: [], ...data } } }),
    { asChannel: true });
}
const worker = (name: string, extra: Record<string, unknown> = {}, forAgent = agentId) =>
  db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: forAgent, name, slug: name.toLowerCase(), ...extra }, select: { id: true } });
const memberOf = (workerId: string, channelId = channel.id) => db.channelMember.findFirst({ where: { channelId, workerId } });
const oldOf = (workerId: string, channelId = channel.id) => db.channelReadState.findFirst({ where: { channelId, workerId } });
const agentOldRow = (forAgent = agentId, channelId = channel.id) => db.channelReadState.findFirst({ where: { channelId, agentId: forAgent, appId: app.id } });
const earlier = (ms: number) => new Date(Date.now() - ms);
/** The function called on a row built in memory (never inserted), so no trigger is disabled and no fence is off (#9201 item 5). */
const callMark = (row: Record<string, unknown>) =>
  db.$executeRaw`SELECT channel_member_mark_from_read_state(jsonb_populate_record(NULL::channel_read_states, ${JSON.stringify({ id: generateId(), ...row })}::jsonb))`;

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Marks', urn: `marks-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 86_000_000 + n, githubUsername: `mk-m-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } }); // #3628: a worker reads the App's register through an INSTALLED Agent
  // The first Worker of an Agent is the OLDEST one: pin the order rather than rely on two inserts a millisecond apart.
  kit = await worker('Kit', { createdAt: earlier(2 * 3600_000) });
  rook = await worker('Rook', { createdAt: earlier(3600_000) });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  for (const w of [kit, rook]) await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w.id, role: 'BOTH' } });
});

describe('#8886 acceptance: a worker\'s mark advanced through its session moves the member row, and the wake engine sees it', () => {
  it('a chat read through the worker\'s own session moves its member row (and the backup), to the same mark', async () => {
    const s = await db.session.create({ data: { id: generateId(), appId: app.id, userId: manager.id, workerId: kit.id, agentId } as any });
    for (let i = 1; i <= 3; i++) await say(`@kit m${i}`, { mentions: ['kit'] });
    const page = await Q.channelMessages({}, { channelRef: channel.id, sinceSeq: 0, limit: 20 }, { ...ctx(manager.id), appId: app.id, sessionId: s.id });
    expect(page.readMark).toMatchObject({ moved: true, readPosition: 3 });
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 3, channelIncarnation: 1 });
    expect(await oldOf(kit.id)).toMatchObject({ lastSeenSeq: 3 });
  });

  it('the wake engine reads the member row: a worker whose member mark covers the mentions is not due, with no backup row at all', async () => {
    for (let i = 1; i <= 3; i++) await say(`@kit m${i}`, { mentions: ['kit'] });
    const due = async () => (await computeDueWakes({ ctx: ctx(manager.id), app: { id: app.id, organizationId: org.id, ownerUserId: null }, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, preview: true })).wakes.map((w) => w.workerId);
    expect(await due()).toContain(kit.id);
    await db.channelMember.updateMany({ where: { channelId: channel.id, workerId: kit.id }, data: { lastSeenSeq: 3, channelIncarnation: 1 } }); // #8887: the rule made the row at mark 0
    expect(await oldOf(kit.id)).toBeNull();
    expect(await due()).not.toContain(kit.id);
  });

  it('one path, session read to wake scan: a worker due for its mentions stops being due once its own session has read them', async () => {
    const s = await db.session.create({ data: { id: generateId(), appId: app.id, userId: manager.id, workerId: kit.id, agentId } as any });
    for (let i = 1; i <= 3; i++) await say(`@kit m${i}`, { mentions: ['kit'] });
    const due = async () => (await computeDueWakes({ ctx: ctx(manager.id), app: { id: app.id, organizationId: org.id, ownerUserId: null }, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, preview: true })).wakes.map((w) => w.workerId);
    expect(await due()).toContain(kit.id);
    const page = await Q.channelMessages({}, { channelRef: channel.id, sinceSeq: 0, limit: 20 }, { ...ctx(manager.id), appId: app.id, sessionId: s.id });
    expect(page.readMark).toMatchObject({ moved: true, readPosition: 3 });
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 3 });
    expect(await due()).not.toContain(kit.id);
  });

  it('a read of the member row wins over the backup: nothing reads channel_read_states', async () => {
    await say('one'); await say('two');
    await db.channelMember.updateMany({ where: { channelId: channel.id, workerId: kit.id }, data: { lastSeenSeq: 2 } });
    await db.channelMember.deleteMany({ where: { workerId: rook.id } });
    expect(await readStatesFor(db, { workerId: kit.id }, [channel.id])).toEqual(new Map([[channel.id, 2]]));
    expect(await readStatesFor(db, { workerId: rook.id }, [channel.id])).toEqual(new Map());
  });
});

describe('#8886 the dual write and its winner', () => {
  // #8887: a rule now makes member rows; these tests are about the rows a MARK makes, so they start from none.
  beforeEach(async () => { await db.channelMember.deleteMany(); });

  it('a lower mark changes neither home; a higher one moves both, in one transaction', async () => {
    await advanceReadState(db, { workerId: kit.id }, channel.id, 5);
    expect([(await memberOf(kit.id))?.lastSeenSeq, (await oldOf(kit.id))?.lastSeenSeq]).toEqual([5, 5]);
    expect(await advanceReadState(db, { workerId: kit.id }, channel.id, 3)).toBe(5);
    expect([(await memberOf(kit.id))?.lastSeenSeq, (await oldOf(kit.id))?.lastSeenSeq]).toEqual([5, 5]);
    await advanceReadState(db, { workerId: kit.id }, channel.id, 7);
    expect([(await memberOf(kit.id))?.lastSeenSeq, (await oldOf(kit.id))?.lastSeenSeq]).toEqual([7, 7]);
  });

  it('both writes commit or neither does', async () => {
    await expect(db.$transaction(async (tx) => {
      await advanceReadState(tx as never, { workerId: rook.id }, channel.id, 4);
      expect((await tx.channelMember.findFirst({ where: { workerId: rook.id } }))?.lastSeenSeq).toBe(4);
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    expect(await memberOf(rook.id)).toBeNull();
    expect(await oldOf(rook.id)).toBeNull();
  });

  it('the label follows the mark: a raise records the channel incarnation, an equal or lower mark never relabels it', async () => {
    await db.channel.update({ where: { id: channel.id }, data: { incarnation: 2 } });
    await advanceReadState(db, { workerId: kit.id }, channel.id, 2);
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 2, channelIncarnation: 2 });
    await db.channel.update({ where: { id: channel.id }, data: { incarnation: 3 } });
    await advanceReadState(db, { workerId: kit.id }, channel.id, 2);
    expect((await memberOf(kit.id))?.channelIncarnation).toBe(2);
    await advanceReadState(db, { workerId: kit.id }, channel.id, 4);
    expect((await memberOf(kit.id))?.channelIncarnation).toBe(3);
    expect(await readStateIncarnations(db, { workerId: kit.id }, channel.id)).toEqual({ channelIncarnation: 3, cursorIncarnation: 3 });
  });

  it('a check stamped after an Agent cursor raised the member mark records the check and leaves the mark and its label alone (#9201)', async () => {
    await advanceReadState(db, { agentId, appId: app.id }, channel.id, 5); // lands on Kit, the oldest, under incarnation 1
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 5, channelIncarnation: 1, lastCheckedAt: null });
    expect(await stampChannelCheck(db, kit.id, channel.id)).toBe(true); // the Worker's own row is made at mark 0, label NULL
    const row = await memberOf(kit.id);
    expect(row).toMatchObject({ lastSeenSeq: 5, channelIncarnation: 1 });
    expect(row?.lastCheckedAt).toBeInstanceOf(Date);
  });

  it('the function relabels only on a raise: a lower or equal mark under another label, with a changed check time, keeps the mark and the label (#9201)', async () => {
    await advanceReadState(db, { workerId: kit.id }, channel.id, 4); // both homes: mark 4, label 1
    const checkedAt = earlier(60_000);
    await callMark({ worker_id: kit.id, channel_id: channel.id, last_seen_seq: 2, channel_incarnation: 3, last_checked_at: checkedAt.toISOString(), updated_at: new Date().toISOString() });
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 4, channelIncarnation: 1, lastCheckedAt: checkedAt });
    const laterAt = new Date(checkedAt.getTime() + 1000);
    // equal mark, the two homes' labels differ (1 on the member row, 2 on the old row): the member row's label stays
    await callMark({ worker_id: kit.id, channel_id: channel.id, last_seen_seq: 4, channel_incarnation: 2, last_checked_at: laterAt.toISOString(), updated_at: new Date().toISOString() });
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 4, channelIncarnation: 1, lastCheckedAt: laterAt });
    // a raise takes the label of the write
    await callMark({ worker_id: kit.id, channel_id: channel.id, last_seen_seq: 5, channel_incarnation: 2, last_checked_at: laterAt.toISOString(), updated_at: new Date().toISOString() });
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 5, channelIncarnation: 2 });
  });

  it('the upsert guard: an Agent cursor below the member mark changes nothing in the row, not even its update time (#9201)', async () => {
    await advanceReadState(db, { workerId: kit.id }, channel.id, 6);
    const before = await memberOf(kit.id);
    await callMark({ agent_id: agentId, app_id: app.id, channel_id: channel.id, last_seen_seq: 4, channel_incarnation: 1, updated_at: new Date(Date.now() + 3600_000).toISOString() });
    const after = await memberOf(kit.id);
    expect(after).toMatchObject({ lastSeenSeq: 6 });
    expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
  });

  it('a read after an incarnation bump claims no position from the member row, as it did from the backup', async () => {
    const s = await db.session.create({ data: { id: generateId(), appId: app.id, userId: manager.id, workerId: kit.id, agentId } as any });
    for (let i = 1; i <= 3; i++) await say(`@kit m${i}`, { mentions: ['kit'] });
    await db.channelMember.create({ data: { channelId: channel.id, workerId: kit.id, lastSeenSeq: 3, channelIncarnation: 1 } });
    await db.channel.update({ where: { id: channel.id }, data: { incarnation: { increment: 1 } } });
    const page = await Q.channelMessages({}, { channelRef: channel.id, sinceSeq: 3, limit: 20 }, { ...ctx(manager.id), appId: app.id, sessionId: s.id });
    expect(page.readMark.readPosition).toBeNull();
  });

  it('a read from the member mark is not a gap: the member row is the mark the read is judged against', async () => {
    const s = await db.session.create({ data: { id: generateId(), appId: app.id, userId: manager.id, workerId: kit.id, agentId } as any });
    for (let i = 1; i <= 4; i++) await say(`@kit m${i}`, { mentions: ['kit'] });
    await db.channelMember.create({ data: { channelId: channel.id, workerId: kit.id, lastSeenSeq: 2, channelIncarnation: 1 } });
    const page = await Q.channelMessages({}, { channelRef: channel.id, sinceSeq: 2, limit: 20 }, { ...ctx(manager.id), appId: app.id, sessionId: s.id });
    expect(page.readMark).toMatchObject({ moved: true, readPosition: 4 });
    expect((await memberOf(kit.id))?.lastSeenSeq).toBe(4);
  });
});

describe('#8886 security: a row a mark makes is not a membership', () => {
  // #8887: a rule now makes member rows; these tests are about the rows a MARK makes, so they start from none.
  beforeEach(async () => { await db.channelMember.deleteMany(); });

  it('a Worker\'s own mark and an Agent cursor both make rows that are inactive, cannot post and notify NONE; a later raise leaves those columns alone', async () => {
    await advanceReadState(db, { workerId: kit.id }, channel.id, 2);
    await advanceReadState(db, { workerId: rook.id }, channel.id, 1);
    await advanceReadState(db, { agentId, appId: app.id }, channel.id, 5); // lands on Kit, the oldest
    for (const w of [kit, rook]) expect(await memberOf(w.id)).toMatchObject({ active: false, canPost: false, notify: 'NONE', addedBy: null });
    expect((await memberOf(kit.id))?.lastSeenSeq).toBe(5);
    // a deliberate writer's choice survives a later mark
    await db.channelMember.updateMany({ where: { workerId: kit.id }, data: { active: true, canPost: true, notify: 'ALL' } });
    await advanceReadState(db, { workerId: kit.id }, channel.id, 9);
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 9, active: true, canPost: true, notify: 'ALL' });
  });

  it('the migration\'s copy makes the same not-yet-member rows', async () => {
    // The function is called on a row built in memory (#9201 item 5): no trigger is disabled, so the Worker fence stays on.
    await callMark({ worker_id: rook.id, channel_id: channel.id, last_seen_seq: 3, updated_at: new Date().toISOString() });
    expect(await memberOf(rook.id)).toMatchObject({ lastSeenSeq: 3, active: false, canPost: false, notify: 'NONE' });
  });

  it('an equal mark under a newer incarnation does not relabel, and a Worker whose mark an Agent cursor raised is told the larger mark', async () => {
    await advanceReadState(db, { workerId: kit.id }, channel.id, 4);
    await db.channel.update({ where: { id: channel.id }, data: { incarnation: 2 } });
    expect(await advanceReadState(db, { workerId: kit.id }, channel.id, 4)).toBe(4);
    expect((await memberOf(kit.id))?.channelIncarnation).toBe(1);
    await advanceReadState(db, { agentId, appId: app.id }, channel.id, 11);
    expect(await advanceReadState(db, { workerId: kit.id }, channel.id, 6)).toBe(11);
  });
});

describe('#8886 the check and response stamps, and the readers of them', () => {
  // #8887: a rule now makes member rows; these tests are about the rows a MARK makes, so they start from none.
  beforeEach(async () => { await db.channelMember.deleteMany(); });

  it('a check stamps the member row (made at 0 when there is none); a response stamps only its response time', async () => {
    expect(await stampChannelCheck(db, kit.id, channel.id)).toBe(true);
    const checked = await memberOf(kit.id);
    expect(checked).toMatchObject({ lastSeenSeq: 0, lastRespondedAt: null });
    expect(checked?.lastCheckedAt).toBeInstanceOf(Date);
    expect(await stampChannelResponse(db, kit.id, channel.id)).toBe(true);
    const responded = await memberOf(kit.id);
    expect(responded?.lastRespondedAt).toBeInstanceOf(Date);
    expect(responded?.lastCheckedAt?.getTime()).toBe(checked?.lastCheckedAt?.getTime());
    expect(responded?.lastSeenSeq).toBe(0);
    expect((await oldOf(kit.id))?.lastRespondedAt).toBeInstanceOf(Date);
  });

  it('the check status of a worker is read from its member row', async () => {
    const at = earlier(2 * 60_000);
    await db.channelMember.create({ data: { channelId: channel.id, workerId: kit.id, lastCheckedAt: at } });
    expect(await oldOf(kit.id)).toBeNull();
    const status = (await loadWorkerCheckStatuses(db, { appId: app.id, teamChannelId: channel.id, workerIds: [kit.id], now: new Date() })).get(kit.id);
    expect(status?.lastCheckedAt?.getTime()).toBe(at.getTime());
  });
});

describe('#8886 an Agent-in-App cursor goes to the member row of the Agent\'s first non-retired Worker', () => {
  // #8887: a rule now makes member rows; these tests are about the rows a MARK makes, so they start from none.
  beforeEach(async () => { await db.channelMember.deleteMany(); });

  it('a cursor ahead of that Worker\'s own mark moves the member mark up', async () => {
    await advanceReadState(db, { workerId: kit.id }, channel.id, 2);
    await advanceReadState(db, { agentId, appId: app.id }, channel.id, 5);
    expect((await memberOf(kit.id))?.lastSeenSeq).toBe(5);
    expect(await memberOf(rook.id)).toBeNull();
    expect((await agentOldRow())?.lastSeenSeq).toBe(5);
  });

  it('a cursor behind it leaves it unchanged, and the Agent reads the Worker\'s mark', async () => {
    await advanceReadState(db, { workerId: kit.id }, channel.id, 6);
    expect(await advanceReadState(db, { agentId, appId: app.id }, channel.id, 4)).toBe(6);
    expect((await memberOf(kit.id))?.lastSeenSeq).toBe(6);
    expect(await readStatesFor(db, { agentId, appId: app.id }, [channel.id])).toEqual(new Map([[channel.id, 6]]));
  });

  it('the first Worker is the oldest one not retired', async () => {
    await db.worker.update({ where: { id: kit.id }, data: { retiredAt: new Date() } });
    await advanceReadState(db, { agentId, appId: app.id }, channel.id, 3);
    expect(await memberOf(kit.id)).toBeNull();
    expect((await memberOf(rook.id))?.lastSeenSeq).toBe(3);
  });

  it('an Agent with no non-retired Worker in the App writes no member row', async () => {
    const lone = (await M.createAgent({}, { orgRef: org.id, name: 'Lone' }, ctx(manager.id))).id as string;
    await advanceReadState(db, { agentId: lone, appId: app.id }, channel.id, 4);
    expect((await agentOldRow(lone))?.lastSeenSeq).toBe(4);
    expect(await db.channelMember.count()).toBe(0);
  });
});

describe('#8886 the migration copies what is there, and the dry run names what it drops', () => {
  // #8887: a rule now makes member rows; these tests are about the rows a MARK makes, so they start from none.
  beforeEach(async () => { await db.channelMember.deleteMany(); });

  const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
  const MIGRATION = 'migrations/20261228120000_channel_member_marks/migration.sql';
  const run = async (sql: string) => {
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return await c.query(sql); } finally { await c.end(); }
  };
  // #9303: the migration under test replaces `channel_member_mark_from_read_state` with its own (older) definition. A fork's database
  // lives on across files, so put the current one back (the last file post-push applies, which defines it); otherwise the files that
  // run after this one in the fork see the old shape.
  const restoreCurrentMarkFunction = () => run(read('channel-member-register-invariants.sql'));
  afterEach(restoreCurrentMarkFunction);

  it('ships the invariants file verbatim and the post-push file includes it', () => {
    expect(read(MIGRATION)).toContain(read('channel-member-marks-invariants.sql'));
    expect(read('post-push.sql')).toContain('\\ir channel-member-marks-invariants.sql');
  });

  it('copies the worker rows and the agent cursors, the higher mark winning, and a second run changes nothing', async () => {
    const lone = (await M.createAgent({}, { orgRef: org.id, name: 'Lone' }, ctx(manager.id))).id as string;
    const other = (await ensureChannelWithRoot(db, { memoryId: channel.memoryId, loc: 'chats:other', name: 'other', createdBy: manager.id })).channel;
    const checkedAt = earlier(3600_000);
    await db.$executeRaw`ALTER TABLE channel_read_states DISABLE TRIGGER channel_member_mark_8886`; // only the mark trigger: the Worker fence stays on
    try {
      await db.channelReadState.create({ data: { workerId: kit.id, appId: app.id, channelId: channel.id, lastSeenSeq: 2, channelIncarnation: 1, lastCheckedAt: checkedAt } });
      await db.channelReadState.create({ data: { workerId: rook.id, appId: app.id, channelId: channel.id, lastSeenSeq: 9, channelIncarnation: 1 } });
      await db.channelReadState.create({ data: { agentId, appId: app.id, channelId: channel.id, lastSeenSeq: 5, channelIncarnation: 1 } });
      await db.channelReadState.create({ data: { agentId, appId: app.id, channelId: other.id, lastSeenSeq: 3, channelIncarnation: 1 } });
      await db.channelReadState.create({ data: { agentId: lone, appId: app.id, channelId: channel.id, lastSeenSeq: 4, channelIncarnation: 1 } });
    } finally {
      await db.$executeRaw`ALTER TABLE channel_read_states ENABLE TRIGGER channel_member_mark_8886`;
    }
    expect(await db.channelMember.count()).toBe(0);
    // Kit already holds a member mark above the cursor on `other`, so that cursor is one the migration keeps.
    await db.channelMember.create({ data: { channelId: other.id, workerId: kit.id, lastSeenSeq: 6 } });
    const dry = await run(read('../scripts/db/channel-member-marks-dry-run-8886.sql'));
    const rows = (Array.isArray(dry) ? dry[dry.length - 1] : dry).rows as Array<Record<string, unknown>>;
    // All four kinds, each with the row it names: a Worker's own row copied, a cursor that raises, one that keeps, one dropped.
    const line = (r: Record<string, unknown>) => [r.kind, r.channel_id, r.agent_id, r.worker_id, r.last_seen_seq, r.member_seq].join('|');
    expect(rows.map(line).sort()).toEqual([
      ['agent_dropped', channel.id, lone, null, 4, null],
      ['agent_keeps', other.id, agentId, kit.id, 3, 6],
      ['agent_raises', channel.id, agentId, kit.id, 5, null],
      ['worker_copy', channel.id, null, kit.id, 2, null],
      ['worker_copy', channel.id, null, rook.id, 9, null],
    ].map((r) => r.join('|')).sort());

    await run(read(MIGRATION));
    const marks = async () => (await db.channelMember.findMany({ orderBy: [{ channelId: 'asc' }, { workerId: 'asc' }] })).map((m) => [m.channelId, m.workerId, m.lastSeenSeq, m.lastCheckedAt?.getTime() ?? null]).sort();
    const after = await marks();
    expect(after).toEqual([
      [channel.id, kit.id, 5, checkedAt.getTime()],
      [channel.id, rook.id, 9, null],
      [other.id, kit.id, 6, null],
    ].sort());
    await run(read(MIGRATION));
    expect(await marks()).toEqual(after);
  });

  // #9303: a fork reuses one cloned database across files, and the migration above redefines the mark function in the C3a shape
  // (a row a mark makes: active false and NOT left). Left in place, every later file of the fork (server.register, ownWorkerSessions)
  // made member rows `channel_member_add` cannot revive, and its register came back empty. This describe puts the current definition back.
  it('#9303 leaves the current mark function in place: a row a mark makes is a LEFT row that an add can bring back', async () => {
    // runs right after the test above, which applied the migration: only the afterEach above stands between it and this read
    await db.channelReadState.create({ data: { workerId: kit.id, appId: app.id, channelId: channel.id, lastSeenSeq: 1, channelIncarnation: 1 } });
    expect(await memberOf(kit.id)).toMatchObject({ active: false, canPost: false, notify: 'NONE' });
    expect((await memberOf(kit.id))?.removedAt).not.toBeNull();
  });
});
