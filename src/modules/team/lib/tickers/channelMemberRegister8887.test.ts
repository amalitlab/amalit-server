/**
 * #8887 (#6382 piece 2, slice C3b): the register's rules become Channel member rows. Plan:
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge, B1, B7, 5.2, 5.6, with Vera's Spec FIT on the issue.
 *
 * Every reader of the register (the briefing, the run snapshot, the wake scan, the marks) now reads member rows; a rule is mapped onto the
 * member rows of the Workers it covers by ONE set of SQL functions, which a trigger on `register_entries` calls for every write and the
 * migration's copy calls for every rule already there. Casting a Worker, and the first naming of a nameless install-made one, add it to
 * the App's default Channel with its mark at the head; nothing else adds a Worker (B7: an install adds no one).
 *
 * A row a read mark makes (C3a) is a LEFT row, not a paused member: C4 lists and joins by `removed_at`, and a mark-only row must not read
 * as a membership (the C3a security finding, carried to this slice because C4 makes it visible).
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from './dueWakes.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { advanceReadState } from '../../../platform/lib/channelReadState.js';
import { ensureInstallRegisterRows } from '../../../platform/lib/registerInstall.js';
import { initializeCastChannelHeads, resolveRegister } from '../../../platform/lib/resolveRegister.js';
import { addInstallWorker } from '../../../platform/test/installWorker.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let agentId: string;
let manager: { id: string };
let kit: { id: string };
let rook: { id: string };
let team: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let other: { id: string };
let n = 0;

const earlier = (ms: number) => new Date(Date.now() - ms);
const worker = (name: string | null, extra: Record<string, unknown> = {}, forApp = app.id, forAgent = agentId) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: forApp, agentId: forAgent, name, slug: name ? name.toLowerCase() : generateId(), ...extra },
    select: { id: true },
  });
const memberOf = (workerId: string, channelId = team.id) => db.channelMember.findFirst({ where: { channelId, workerId } });
const rule = (data: Record<string, unknown>) => db.registerEntry.create({ data: { id: generateId(), channelId: other.id, ...data } as any });
const channelsOf = async (workerId: string) =>
  (await db.channelMember.findMany({ where: { workerId, removedAt: null, active: true }, select: { channelId: true } })).map((m) => m.channelId).sort();

async function say(body: string, mentions: string[] = []) {
  const enc = await getMemoryEncryptionInfo(db, team.memoryId);
  return appendChatMessage(db, { id: team.chatRootNodeId, memoryId: team.memoryId, loc: team.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: team.memoryId, loc: `${team.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: team.id, content: body, tags: [], data: { mentions } } }),
    { asChannel: true });
}

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Reg', urn: `reg-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 87_000_000 + n, githubUsername: `rg-m-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent', personaRole: 'server-engineer' }, ctx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  kit = await worker('Kit', { createdAt: earlier(2 * 3600_000) });
  rook = await worker('Rook', { createdAt: earlier(3600_000) });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id });
  team = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  other = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:other', name: 'other', createdBy: manager.id })).channel;
  // Start with no rules and no members: the default Channel's install row (written when it is made) and what it covered are not under test.
  await db.registerEntry.deleteMany();
  await db.channelMember.deleteMany();
});

describe('#8887 a row a read mark makes is a left row, not a membership', () => {
  it('a mark write makes a row with removed_at set, inactive, cannot post, notify NONE; a listing by removed_at does not see it', async () => {
    await advanceReadState(db, { workerId: kit.id }, team.id, 2);
    const row = await memberOf(kit.id);
    expect(row).toMatchObject({ lastSeenSeq: 2, active: false, canPost: false, notify: 'NONE', addedBy: null, removedBy: null });
    expect(row?.removedAt).not.toBeNull();
    expect(await db.channelMember.count({ where: { channelId: team.id, removedAt: null } })).toBe(0);
  });

  it('a later raise of the mark leaves it a left row', async () => {
    await advanceReadState(db, { workerId: kit.id }, team.id, 1);
    await advanceReadState(db, { workerId: kit.id }, team.id, 4);
    const row = await memberOf(kit.id);
    expect(row?.lastSeenSeq).toBe(4);
    expect(row?.removedAt).not.toBeNull();
  });

  it('bringing it back (a rule, a cast) keeps the mark it had', async () => {
    await advanceReadState(db, { workerId: kit.id }, team.id, 3);
    await rule({ appId: app.id, channelId: team.id, attendeeWorkerId: kit.id });
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 3, active: true, canPost: true, notify: 'ALL', removedAt: null });
  });
});

describe('#9212 a rule\'s return keeps a pause, and a mark-only row is not a pause (security seat AT50.24.1.3, P2-2)', () => {
  it('a Worker paused by a writer, its rule deleted and written again: back as a member, still paused by the writer', async () => {
    const first = await rule({ appId: app.id, attendeeWorkerId: kit.id });
    await db.channelMember.updateMany({ where: { workerId: kit.id, channelId: other.id }, data: { active: false, pausedBy: manager.id } });
    await db.registerEntry.delete({ where: { id: first.id } });
    expect(await memberOf(kit.id, other.id)).toMatchObject({ active: false, pausedBy: manager.id });
    expect((await memberOf(kit.id, other.id))?.removedAt).not.toBeNull();
    await rule({ appId: app.id, attendeeWorkerId: kit.id });
    expect(await memberOf(kit.id, other.id)).toMatchObject({ removedAt: null, active: false, pausedBy: manager.id });
  });

  it('a rule-made Worker a writer muted, set to notify NONE and paused keeps the pause through a rule\'s return (the record tells it from a mark-only row)', async () => {
    const first = await rule({ appId: app.id, attendeeWorkerId: kit.id, role: 'POST' });
    const row = await memberOf(kit.id, other.id);
    expect(row).toMatchObject({ addedBy: null, notify: 'NONE' });
    await db.channelMember.update({ where: { id: row!.id }, data: { canPost: false, active: false, pausedBy: manager.id } });
    await db.registerEntry.delete({ where: { id: first.id } });
    await rule({ appId: app.id, attendeeWorkerId: kit.id, role: 'POST' });
    expect(await memberOf(kit.id, other.id)).toMatchObject({ removedAt: null, active: false, pausedBy: manager.id });
  });

  it('a person adding a Worker over a mark-only row makes an active member, not a paused one', async () => {
    await advanceReadState(db, { workerId: kit.id }, team.id, 1);
    expect(await M.addChannelMember({}, { channelRef: team.id, workerRef: kit.id }, ctx(manager.id))).toMatchObject({
      removedAt: null, active: true, pausedBy: null,
    });
  });

  it('a paused Worker a person removed, added back by a person: still paused', async () => {
    const added = await M.addChannelMember({}, { channelRef: team.id, workerRef: kit.id }, ctx(manager.id));
    await M.updateChannelMember({}, { memberId: added.id, active: false }, ctx(manager.id));
    await M.removeChannelMember({}, { memberId: added.id }, ctx(manager.id));
    expect(await M.addChannelMember({}, { channelRef: team.id, workerRef: kit.id }, ctx(manager.id))).toMatchObject({
      removedAt: null, active: false, pausedBy: manager.id,
    });
  });
});

describe('#8887 acceptance: a Worker cast after the step is a member of the App\'s default Channel, at the head', () => {
  it('castWorker adds the Worker, active, can post, notify ALL, its mark at the head and its label the Channel\'s', async () => {
    await addInstallWorker(db, app.id, agentId);
    await say('one'); await say('two'); await say('three');
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agentId, name: 'Newt' }, ctx(manager.id));
    expect(await memberOf(cast.id)).toMatchObject({ active: true, canPost: true, notify: 'ALL', lastSeenSeq: 3, channelIncarnation: 1, removedAt: null, addedBy: manager.id });
    // the backup a rollback needs holds the same position
    expect((await db.channelReadState.findFirst({ where: { workerId: cast.id, channelId: team.id } }))?.lastSeenSeq).toBe(3);
    // and a Channel that is not the App's default is none of its business
    expect(await memberOf(cast.id, other.id)).toBeNull();
  });

  it('the Agent\'s declared mention-only default makes a mention-only member', async () => {
    await db.agent.update({ where: { id: agentId }, data: { registerDefaults: { mentionOnly: true } } });
    await addInstallWorker(db, app.id, agentId);
    const cast = await M.castWorker({}, { appRef: app.id, agentRef: agentId, name: 'Newt' }, ctx(manager.id));
    expect(await memberOf(cast.id)).toMatchObject({ notify: 'MENTIONS', active: true });
  });

  it('an App with no default Channel adds no one', async () => {
    const lone = await db.app.create({ data: { organizationId: org.id, name: 'Lone', urn: `${org.urn}:lone` }, select: { id: true } });
    const w = await worker('Solo', {}, lone.id);
    await initializeCastChannelHeads(db, w.id, manager.id);
    expect(await db.channelMember.count({ where: { workerId: w.id } })).toBe(0);
  });
});

describe('#8887 a person adding a Worker starts its mark at the head', () => {
  it('addChannelMember of a Worker with no row: a member with its mark at the head', async () => {
    await say('one'); await say('two'); await say('three');
    const row = await M.addChannelMember({}, { channelRef: team.id, workerRef: kit.id }, ctx(manager.id));
    expect(row).toMatchObject({ workerId: kit.id, removedAt: null, lastSeenSeq: 3 });
  });

  it('a row only a read mark made (never added, never read through) starts at the head when added; a row that was read through keeps its mark', async () => {
    await say('one'); await say('two'); await say('three');
    await advanceReadState(db, { workerId: kit.id }, team.id, 1);
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 1 });
    expect(await M.addChannelMember({}, { channelRef: team.id, workerRef: kit.id }, ctx(manager.id))).toMatchObject({ lastSeenSeq: 3, removedAt: null });
    await advanceReadState(db, { workerId: rook.id }, team.id, 1);
    await db.channelMember.update({ where: { channelId_workerId: { channelId: team.id, workerId: rook.id } }, data: { lastCheckedAt: new Date() } });
    expect(await M.addChannelMember({}, { channelRef: team.id, workerRef: rook.id }, ctx(manager.id))).toMatchObject({ lastSeenSeq: 1, removedAt: null });
  });
});

describe('#8887 first naming joins the default Channel at the head; an install adds no one', () => {
  it('a nameless Worker an install made is a member of no team Channel; once named it is a member of the default Channel at the head', async () => {
    const nameless = await worker(null, { runBy: 'PLATFORM' });
    await ensureInstallRegisterRows(db, app.id); // the install row for the Agent: it covers Workers by Agent, and a nameless one is none
    expect(await db.channelMember.count({ where: { workerId: nameless.id, removedAt: null } })).toBe(0); // the install's seeded mark is a left row
    await say('one'); await say('two');
    await M.renameWorker({}, { workerRef: nameless.id, name: 'Wren' }, ctx(manager.id));
    expect(await memberOf(nameless.id)).toMatchObject({ active: true, canPost: true, lastSeenSeq: 2, removedAt: null });
  });

  it('renaming a Worker that already has a name changes no membership', async () => {
    await M.renameWorker({}, { workerRef: kit.id, name: 'Kit2' }, ctx(manager.id));
    expect(await db.channelMember.count({ where: { workerId: kit.id } })).toBe(0);
    await advanceReadState(db, { workerId: kit.id }, team.id, 1);
    const before = await memberOf(kit.id);
    await M.renameWorker({}, { workerRef: kit.id, name: 'Kit3' }, ctx(manager.id));
    expect(await memberOf(kit.id)).toEqual(before);
  });

  it('changeWorkerAgent keeps the Worker\'s memberships and their marks', async () => {
    const second = (await M.createAgent({}, { orgRef: org.id, name: 'Second', personaRole: 'server-engineer' }, ctx(manager.id))).id as string;
    await db.appAgent.create({ data: { appId: app.id, agentId: second } });
    await addInstallWorker(db, app.id, agentId); // the old install keeps a Worker when Kit moves (WORKER_LAST_OF_INSTALL)
    await db.channelMember.create({ data: { channelId: team.id, workerId: kit.id, lastSeenSeq: 3, channelIncarnation: 1 } });
    await M.changeWorkerAgent({}, { workerRef: kit.id, agentRef: second }, ctx(manager.id));
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 3, active: true, removedAt: null });
    expect(await db.channelMember.count({ where: { workerId: kit.id } })).toBe(1);
  });
});

describe('#8887 a rule is mapped onto the member rows of the Workers it covers', () => {
  it('an App rule for everyone covers the App\'s named, live Workers; a retired one and a nameless one are none', async () => {
    const retired = await worker('Gone', { retiredAt: new Date() });
    const nameless = await worker(null, { runBy: 'PLATFORM' });
    await rule({ appId: app.id });
    expect(await channelsOf(kit.id)).toEqual([other.id]);
    expect(await channelsOf(rook.id)).toEqual([other.id]);
    expect(await db.channelMember.count({ where: { workerId: { in: [retired.id, nameless.id] } } })).toBe(0);
  });

  it('an Agent rule covers that Agent\'s Workers only; a Worker rule one Worker', async () => {
    const second = (await M.createAgent({}, { orgRef: org.id, name: 'Second' }, ctx(manager.id))).id as string;
    const otherAgentWorker = await worker('Cleo', {}, app.id, second);
    await rule({ appId: app.id, attendeeAgentId: agentId });
    await rule({ appId: app.id, channelId: team.id, attendeeWorkerId: otherAgentWorker.id });
    expect(await channelsOf(kit.id)).toEqual([other.id]);
    expect(await channelsOf(otherAgentWorker.id)).toEqual([team.id]);
  });

  it('the winning rule decides notify: a Worker rule over an Agent rule over everyone, App over organization', async () => {
    await rule({ appId: app.id, mentionOnly: true });
    expect((await memberOf(kit.id, other.id))?.notify).toBe('MENTIONS');
    await rule({ appId: app.id, attendeeAgentId: agentId, mentionOnly: false });
    expect((await memberOf(kit.id, other.id))?.notify).toBe('ALL');
    await rule({ appId: app.id, attendeeWorkerId: kit.id, role: 'POST' });
    expect((await memberOf(kit.id, other.id))?.notify).toBe('NONE');
    expect((await memberOf(rook.id, other.id))?.notify).toBe('ALL');
    await rule({ organizationId: org.id, attendeeWorkerId: null, attendeeAgentId: agentId, mentionOnly: true, channelId: team.id });
    expect((await memberOf(kit.id, team.id))?.notify).toBe('MENTIONS');
  });

  it('an organization rule covers the Workers of the organization\'s Apps', async () => {
    const second = await db.app.create({ data: { organizationId: org.id, name: 'Second', urn: `${org.urn}:second` }, select: { id: true } });
    const w = await worker('Orla', {}, second.id);
    await rule({ organizationId: org.id });
    expect(await channelsOf(w.id)).toEqual([other.id]);
    expect(await channelsOf(kit.id)).toEqual([other.id]);
  });

  it('a rule written through the register door starts a new member at the Channel\'s head', async () => {
    await db.channel.update({ where: { id: other.id }, data: { lastSeq: 7 } });
    await M.createRegisterEntry({}, { input: { ownerRef: app.urn, channelRef: other.id, attendeeRef: kit.id, mentionOnly: true } }, ctx(manager.id));
    expect(await memberOf(kit.id, other.id)).toMatchObject({ lastSeenSeq: 7, notify: 'MENTIONS', active: true });
  });

  it('updating a rule changes the covered Workers\' notify; deleting it ends the membership of a Worker no other rule covers, the row and its mark stay', async () => {
    const r = await rule({ appId: app.id, attendeeWorkerId: kit.id });
    await advanceReadState(db, { workerId: kit.id }, other.id, 2);
    await db.registerEntry.update({ where: { id: r.id }, data: { mentionOnly: true } });
    expect((await memberOf(kit.id, other.id))?.notify).toBe('MENTIONS');
    await db.registerEntry.update({ where: { id: r.id }, data: { deletedAt: new Date(), deletedBy: manager.id } });
    const row = await memberOf(kit.id, other.id);
    expect(row).toMatchObject({ lastSeenSeq: 2, removedBy: null });
    expect(row?.removedAt).not.toBeNull();
    expect(await channelsOf(kit.id)).toEqual([]);
  });

  it('deleting a rule leaves a Worker another live rule still covers a member', async () => {
    const mine = await rule({ appId: app.id, attendeeWorkerId: kit.id });
    await rule({ appId: app.id });
    await db.registerEntry.update({ where: { id: mine.id }, data: { deletedAt: new Date() } });
    expect(await channelsOf(kit.id)).toEqual([other.id]);
  });
});

describe('#8887 a rule never brings back a Worker a person removed (security P2)', () => {
  it('a rule write, an edit or a delete leaves a removed member removed; a rule-ended row comes back', async () => {
    const r = await rule({ appId: app.id, attendeeWorkerId: kit.id });
    const row = (await memberOf(kit.id, other.id))!;
    await M.removeChannelMember({}, { memberId: row.id }, ctx(manager.id));
    expect(await memberOf(kit.id, other.id)).toMatchObject({ removedBy: manager.id });
    await db.registerEntry.update({ where: { id: r.id }, data: { description: 'edited' } });
    await rule({ appId: app.id });
    expect(await memberOf(kit.id, other.id)).toMatchObject({ removedBy: manager.id });
    expect(await channelsOf(kit.id)).toEqual([]);
    // a Worker the rules ended (no remover named) is brought back by a rule
    await rule({ appId: app.id, attendeeWorkerId: rook.id });
    await db.registerEntry.updateMany({ where: { attendeeWorkerId: rook.id }, data: { deletedAt: new Date() } });
    expect(await channelsOf(rook.id)).toEqual([other.id]); // the everyone rule above still covers it
    await rule({ appId: app.id, attendeeWorkerId: kit.id, channelId: team.id });
    expect((await memberOf(kit.id, team.id))?.removedAt).toBeNull();
  });
});

describe('#8887 a rule write leaves what a person set on a member alone (blind P2)', () => {
  it('a description edit, another rule and another rule\'s delete keep a person\'s pause, notify and can-post; a change to the rule\'s own setting applies', async () => {
    const r = await rule({ appId: app.id, attendeeWorkerId: kit.id });
    await db.channelMember.updateMany({ where: { workerId: kit.id, channelId: other.id }, data: { notify: 'MENTIONS', canPost: false, active: false } });
    await db.registerEntry.update({ where: { id: r.id }, data: { description: 'edited' } });
    const everyone = await rule({ appId: app.id });
    await db.registerEntry.update({ where: { id: everyone.id }, data: { deletedAt: new Date() } });
    expect(await memberOf(kit.id, other.id)).toMatchObject({ notify: 'MENTIONS', canPost: false, active: false, removedAt: null });
    await db.registerEntry.update({ where: { id: r.id }, data: { mentionOnly: false, role: 'POST' } });
    expect(await memberOf(kit.id, other.id)).toMatchObject({ notify: 'NONE', canPost: true });
  });

  it('the briefing shows what the member row holds, whatever the winning rule says', async () => {
    await rule({ appId: app.id, attendeeWorkerId: kit.id, channelId: team.id, description: 'the rule' });
    await db.channelMember.updateMany({ where: { workerId: kit.id, channelId: team.id }, data: { notify: 'MENTIONS', canPost: false } });
    const view = await resolveRegister(db, { attendee: { workerId: kit.id }, actor: ctx(manager.id) });
    expect(view?.rows.find((x) => x.channel.id === team.id)?.entry).toMatchObject({ role: 'WATCH', mentionOnly: true, description: 'the rule' });
  });
});

describe('#8887 every reader reads member rows', () => {
  it('the briefing lists the Channels the Worker is a member of, with their flags', async () => {
    await rule({ appId: app.id, channelId: team.id });
    await rule({ appId: app.id, attendeeWorkerId: kit.id, mentionOnly: true });
    const view = await resolveRegister(db, { attendee: { workerId: kit.id }, actor: ctx(manager.id) });
    expect(view?.rows.map((r) => [r.channel.id, r.entry.mentionOnly]).sort()).toEqual([[team.id, false], [other.id, true]].sort());
  });

  it('a Worker that left (or never joined) is not in the briefing, and an Agent-in-App reads its first Worker\'s memberships', async () => {
    await rule({ appId: app.id, attendeeWorkerId: kit.id });
    await rule({ appId: app.id, attendeeWorkerId: rook.id, channelId: team.id });
    const worker = await resolveRegister(db, { attendee: { workerId: rook.id }, actor: ctx(manager.id) });
    expect(worker?.rows.map((r) => r.channel.id)).toEqual([team.id]);
    const agent = await resolveRegister(db, { attendee: { agentId, appId: app.id }, actor: ctx(manager.id) });
    expect(agent?.rows.map((r) => r.channel.id)).toEqual([other.id]); // Kit is the oldest
  });

  it('the wake scan reads member rows: a Worker that is a member and has not read the mention is due, one that only read is not', async () => {
    await say('@kit hello', ['kit']);
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: team.id, attendeeWorkerId: kit.id } });
    const due = async () => (await computeDueWakes({ ctx: ctx(manager.id), app: { id: app.id, organizationId: org.id, ownerUserId: null }, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, preview: true })).wakes.map((w) => w.workerId);
    expect(await due()).toContain(kit.id);
    await advanceReadState(db, { workerId: rook.id }, team.id, 1); // Rook only read: a left row, no membership, no wake
    expect(await due()).not.toContain(rook.id);
    await advanceReadState(db, { workerId: kit.id }, team.id, 1);
    expect(await due()).not.toContain(kit.id);
  });
});

describe('#8887 the migration expands the rules once, and a second run changes nothing', () => {
  const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
  const MIGRATION = 'migrations/20261228180000_channel_member_register/migration.sql';
  const run = async (sql: string) => {
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return await c.query(sql); } finally { await c.end(); }
  };
  const dataSteps = () => read(MIGRATION).slice(read(MIGRATION).indexOf('-- Data step 1'));
  const snapshot = async () => (await db.channelMember.findMany({ orderBy: [{ channelId: 'asc' }, { workerId: 'asc' }] }))
    .map((m) => [m.channelId, m.workerId, m.notify, m.canPost, m.active, m.lastSeenSeq, m.removedAt?.toISOString() ?? null, m.updatedAt.toISOString()]);

  it('ships the invariants file verbatim and the post-push file includes it', () => {
    expect(read(MIGRATION)).toContain(read('channel-member-register-invariants.sql'));
    expect(read('post-push.sql')).toContain('\\ir channel-member-register-invariants.sql');
  });

  it('turns C3a\'s mark-made rows into left rows, and expands live rules for named, live Workers, keeping every mark', async () => {
    await db.$executeRaw`ALTER TABLE register_entries DISABLE TRIGGER USER`;
    await db.$executeRaw`ALTER TABLE channel_read_states DISABLE TRIGGER USER`;
    try {
      // what C3a's copy left: a mark-made row in its old shape (active false, no removal)
      await db.channelMember.create({ data: { channelId: team.id, workerId: kit.id, lastSeenSeq: 4, active: false, canPost: false, notify: 'NONE' } });
      await db.channelMember.create({ data: { channelId: other.id, workerId: rook.id, lastSeenSeq: 2, active: false, canPost: false, notify: 'NONE' } });
      await rule({ appId: app.id, channelId: team.id, attendeeAgentId: agentId });
      await rule({ appId: app.id, attendeeWorkerId: rook.id, mentionOnly: true });
      const dead = await rule({ appId: app.id, channelId: team.id, attendeeWorkerId: rook.id });
      await db.registerEntry.update({ where: { id: dead.id }, data: { deletedAt: new Date() } });
    } finally {
      await db.$executeRaw`ALTER TABLE register_entries ENABLE TRIGGER USER`;
      await db.$executeRaw`ALTER TABLE channel_read_states ENABLE TRIGGER USER`;
    }
    await run(dataSteps());
    // Kit: the Agent rule's Channel, its mark 4 kept, now a member; Rook: the Worker rule's, mention-only, its mark 2 kept; the dead rule gives none
    expect(await memberOf(kit.id)).toMatchObject({ lastSeenSeq: 4, active: true, canPost: true, notify: 'ALL', removedAt: null });
    expect(await memberOf(rook.id, other.id)).toMatchObject({ lastSeenSeq: 2, active: true, notify: 'MENTIONS', removedAt: null });
    expect(await memberOf(rook.id, team.id)).toMatchObject({ active: true, notify: 'ALL' }); // the Agent rule covers Rook too
    const first = await snapshot();
    await run(dataSteps());
    expect(await snapshot()).toEqual(first);
  });

  it('a Worker a deleted rule covered keeps its row, and a Worker cast later into an App the old organization rule covered is not added by it', async () => {
    await db.$executeRaw`ALTER TABLE register_entries DISABLE TRIGGER USER`;
    let orgRule!: { id: string };
    try {
      orgRule = await rule({ organizationId: org.id, channelId: team.id });
    } finally {
      await db.$executeRaw`ALTER TABLE register_entries ENABLE TRIGGER USER`;
    }
    await run(dataSteps());
    expect(await channelsOf(kit.id)).toEqual([team.id]);
    // the rule is deleted by a means the register's door does not take (a bare soft delete with the trigger off): the row stays
    await db.$executeRaw`ALTER TABLE register_entries DISABLE TRIGGER USER`;
    try { await db.registerEntry.update({ where: { id: orgRule.id }, data: { deletedAt: new Date() } }); } finally { await db.$executeRaw`ALTER TABLE register_entries ENABLE TRIGGER USER`; }
    expect(await memberOf(kit.id)).toMatchObject({ active: true, removedAt: null });
    // a Worker made later in another App of the organization: the organization rule's future reach is gone (D-003)
    const second = await db.app.create({ data: { organizationId: org.id, name: 'Second', urn: `${org.urn}:second` }, select: { id: true } });
    const later = await worker('Late', {}, second.id);
    await initializeCastChannelHeads(db, later.id, manager.id);
    expect(await db.channelMember.count({ where: { workerId: later.id } })).toBe(0);
  });
});
