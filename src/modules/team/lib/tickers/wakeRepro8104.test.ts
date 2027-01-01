/**
 * #8104 (items 8-10 of #7127): reproductions on main, no fix. Each reproduced defect case (9, 10) is an `it.fails`: it states what the wake SHOULD
 * answer and is red today, so the suite stays green and the case turns red-to-fix the day the defect is repaired (remove the
 * `.fails` then). Each has a control that passes, so the fixture is shown to reach the line it is about.
 *
 *  8. NOT REACHABLE. `computeDueWakes` reads `ChannelReadState.lastSeenSeq` without `channelIncarnation` (dueWakes.ts,
 *     `seenOf`), but a channel's seqs never restart across a recreate, so an old cursor never hides a new message (the case
 *     below is a passing pin of that, through the real reset).
 *  9. `exempt` (a manager-authored mention) is read off the scanned messages; a page that already holds a mention stops the
 *     scan, so a manager's mention past that page is not seen, and a wake that is exempt reads as not exempt.
 * 10. `unread`, `unreadMentions` and `throughSeq` count the scanned messages only (`fromSeq` stays exact: the scan starts at the
 *     floor); with a backlog past the page they are lower than the exact count of cor:agt:080:08, and nothing on the wake says so.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from './dueWakes.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
let org: { id: string; urn: string };
let manager: { id: string };
let app: { id: string };
let agent: { id: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let liam: { id: string };

async function say(body: string, data: Record<string, unknown> = {}) {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  return appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: body, data: { mentions: ['liam'], ...data } } }),
    { asChannel: true });
}
const wakeOf = async (scan: { pageRows: number; maxRows: number }) => {
  const page = await computeDueWakes({ ctx: ctx(manager.id), app: { id: app.id, organizationId: org.id, ownerUserId: null }, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, workerIds: [liam.id], scan, preview: true });
  return page.wakes.find((w) => w.workerId === liam.id)?.wake;
};

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'r8104', urn: `r8104-${Date.now()}.com` } });
  manager = await db.user.create({ data: { id: generateId(), githubId: 98_104, githubUsername: `r8104-${Date.now()}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'chats:team', createdBy: manager.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  liam = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Liam', slug: 'liam', heldByUserId: manager.id, heldAt: new Date() }, select: { id: true } });
  await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: liam.id, role: 'BOTH' } });
});

describe('#8104 item 8: the read position is read without its incarnation (not reachable)', () => {
  // Seqs never restart: a recreate keeps the root's allocator counter (channels.ts, #1226) and `highWaterSeq` allocates above it,
  // and a mark-read above the channel's `lastSeq` is refused (SEQ_BEYOND_WATERMARK), so no cursor is ahead of the allocator. A cursor
  // raised under the previous incarnation is therefore always below every message of the new one, and `seenOf` needs no incarnation.
  it('after a real recreate the new messages carry seqs above the old cursor, and the wake counts them', async () => {
    for (let i = 0; i < 5; i++) await say(`old${i}`);
    await db.channelReadState.create({ data: { workerId: liam.id, channelId: channel.id, lastSeenSeq: 5, channelIncarnation: 1 } });
    // Delete and recreate at the same address: the tombstoned address is reused as a new, empty incarnation (#1226).
    await (resolvers.Mutation as any).deleteChannel({}, { ref: channel.id }, ctx(manager.id));
    await ensureChannelWithRoot(db, { memoryId: channel.memoryId, loc: channel.loc, name: channel.loc, createdBy: manager.id });
    const after = await db.channel.findUniqueOrThrow({ where: { id: channel.id }, select: { incarnation: true, lastSeq: true } });
    expect(after).toEqual({ incarnation: 2, lastSeq: 0 });
    const seqs: number[] = [];
    for (let i = 0; i < 3; i++) seqs.push((await say(`new${i}`)).seq);
    expect(seqs).toEqual([6, 7, 8]);
    expect(await wakeOf({ pageRows: 50, maxRows: 500 })).toMatchObject({ unreadMentions: 3 });
  });
});

describe('#8104 item 9: exempt past the first page of the scan', () => {
  it('control: the manager\'s mention on the first page makes the wake exempt', async () => {
    await say('a'); await say('b', { managerPost: true }); await say('c');
    expect(await wakeOf({ pageRows: 3, maxRows: 500 })).toMatchObject({ exempt: true });
  });
  it('control: with the whole backlog on one page the wake is exempt', async () => {
    for (let i = 0; i < 3; i++) await say(`m${i}`);
    await say('manager', { managerPost: true });
    expect(await wakeOf({ pageRows: 50, maxRows: 500 })).toMatchObject({ exempt: true });
  });
  it.fails('the wake is exempt when the manager\'s mention lies past the first page', async () => {
    for (let i = 0; i < 3; i++) await say(`m${i}`);
    await say('manager', { managerPost: true });
    expect(await wakeOf({ pageRows: 3, maxRows: 500 })).toMatchObject({ exempt: true });
  });
});

describe('#8104 item 10: unread, unreadMentions and fromSeq over a backlog larger than the scan', () => {
  it('control: a backlog inside one page is counted exactly', async () => {
    for (let i = 0; i < 8; i++) await say(`m${i}`);
    expect(await wakeOf({ pageRows: 50, maxRows: 500 })).toMatchObject({ unread: 8, unreadMentions: 8 });
  });
  it.fails('a backlog of 8 mentions is counted as 8 when the scan page holds 3', async () => {
    for (let i = 0; i < 8; i++) await say(`m${i}`);
    expect(await wakeOf({ pageRows: 3, maxRows: 500 })).toMatchObject({ unread: 8, unreadMentions: 8 });
  });
  it('fromSeq stays exact: the scan starts at the floor, so the first unread seq is the first one loaded (1)', async () => {
    for (let i = 0; i < 8; i++) await say(`m${i}`);
    expect((await wakeOf({ pageRows: 3, maxRows: 500 }))?.channels[0]).toMatchObject({ fromSeq: 1 });
  });
  it.fails('throughSeq is the last unread seq (8) when the scan page holds 3', async () => {
    for (let i = 0; i < 8; i++) await say(`m${i}`);
    expect((await wakeOf({ pageRows: 3, maxRows: 500 }))?.channels[0]).toMatchObject({ fromSeq: 1, throughSeq: 8 });
  });
});
