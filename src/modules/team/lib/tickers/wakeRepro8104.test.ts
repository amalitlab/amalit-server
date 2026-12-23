/**
 * #8104 (items 8-10 of #7127): reproductions on main, no fix. Each defect case is an `it.fails`: it states what the wake SHOULD
 * answer and is red today, so the suite stays green and the case turns red-to-fix the day the defect is repaired (remove the
 * `.fails` then). Each has a control that passes, so the fixture is shown to reach the line it is about.
 *
 *  8. `computeDueWakes` reads `ChannelReadState.lastSeenSeq` without `channelIncarnation` (dueWakes.ts, `seenOf`), where the
 *     delivered-through mark IS compared with the channel's incarnation. A cursor raised under an earlier incarnation of a
 *     recreated channel (seqs restarted) hides the new channel's first messages.
 *  9. `exempt` (a manager-authored mention) is read off the scanned messages; a page that already holds a mention stops the
 *     scan, so a manager's mention past that page is not seen, and a wake that is exempt reads as not exempt.
 * 10. `unread`, `unreadMentions` and `fromSeq` count the scanned messages only; with a backlog past the page they are lower
 *     than the exact count of cor:agt:080:08, and nothing on the wake says so.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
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

describe('#8104 item 8: the read position is read without its incarnation', () => {
  const recreate = async () => {
    await db.channelReadState.create({ data: { workerId: liam.id, channelId: channel.id, lastSeenSeq: 5, channelIncarnation: 1 } });
    // The channel is recreated: its seqs restart and its incarnation moves.
    await db.channel.update({ where: { id: channel.id }, data: { incarnation: { increment: 1 }, lastSeq: 0 } });
  };
  it('control: a cursor of the CURRENT incarnation at seq 5 hides seqs 1-3, as it should', async () => {
    await db.channelReadState.create({ data: { workerId: liam.id, channelId: channel.id, lastSeenSeq: 5, channelIncarnation: 1 } });
    await db.channel.update({ where: { id: channel.id }, data: { lastSeq: 0 } });
    for (let i = 0; i < 3; i++) await say(`m${i}`);
    expect(await wakeOf({ pageRows: 50, maxRows: 500 })).toBeUndefined();
  });
  it.fails('a cursor raised under the previous incarnation does not hide the recreated channel\'s first messages', async () => {
    await recreate();
    for (let i = 0; i < 3; i++) await say(`m${i}`);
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
});
