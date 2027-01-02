/**
 * #1616 (QHR = A, Holger 2026-12-15): every chat read reports whether the caller's OWN read mark moved and, if not,
 * why and where it stands. One probe per case the gate lists: gap, beforeSeq, offset, limit <= 0, cursor-less,
 * encrypted, ALL-relevance ticker, plus the answer for a read with no own session (NOT_APPLICABLE).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { describeReadMark, reportOwnChannelRead } from '../../../lib/ownWorkerSessions.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { appendChatMessage } from '../../../lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const failNextReport = vi.hoisted(() => ({ on: false }));
vi.mock('../../../lib/ownWorkerSessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/ownWorkerSessions.js')>();
  return {
    ...actual,
    reportOwnChannelRead: (...a: Parameters<typeof actual.reportOwnChannelRead>) => {
      if (failNextReport.on) throw new Error('boom');
      return actual.reportOwnChannelRead(...a);
    },
  };
});
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
let org: { id: string; urn: string };
let app: { id: string; urn: string };
let agentId: string;
let manager: { id: string };
let kit: { id: string; name: string | null };
let rook: { id: string; name: string | null };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
async function say(body: string, data: Record<string, unknown> = {}) {
  const enc = await getMemoryEncryptionInfo(db, channel.memoryId);
  return appendChatMessage(db, { id: channel.chatRootNodeId, memoryId: channel.memoryId, loc: channel.loc }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: channel.memoryId, loc: `${channel.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: body, data: { authorName: 'Ada', mentions: [], ...data } } }),
    { asChannel: true });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Batches', urn: `batches-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 81_000_000 + n, githubUsername: `bt-m-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } }); // #3628: a worker reads the App's register through an INSTALLED Agent
  kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit' }, select: { id: true, name: true } });
  rook = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Rook', slug: 'rook' }, select: { id: true, name: true } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  for (const w of [kit, rook]) await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w.id, role: 'BOTH' } });
});

const mentionOnly = (w: { id: string } = kit) => db.registerEntry.updateMany({ where: { attendeeWorkerId: w.id, channelId: channel.id }, data: { mentionOnly: true } });

async function ownSession(data: Record<string, unknown> = {}) {
  return db.session.create({ data: { id: generateId(), appId: app.id, userId: manager.id, workerId: kit.id, agentId, ...data } as any });
}
const selfCtx = (s: { id: string }, extra: Partial<Context> = {}): Context => ({ ...ctx(manager.id), appId: app.id, sessionId: s.id, ...extra });
const full = (s: { id: string }, args: Record<string, unknown>) => Q.channelMessages({}, { channelRef: channel.id, ...args }, selfCtx(s));
const mentions = (s: { id: string }, args: Record<string, unknown>) => full(s, { mentionsRef: kit.id, ...args });
const mark = (page: any) => page.readMark;

async function seed(n: number) {
  for (let i = 1; i <= n; i++) await say(`@kit m${i}`, { mentions: ['kit'] });
}

describe('#1616 a chat read reports its own read mark', () => {
  it('channelMessages: a throwing mark write answers FAILED with no positions, and the page still stands', async () => {
    const s = await ownSession();
    await seed(2);
    failNextReport.on = true;
    try {
      const page = await full(s, { sinceSeq: 0, limit: 20 });
      expect(page.items).toHaveLength(2);
      expect(mark(page)).toMatchObject({ moved: false, reason: 'FAILED', readPosition: null, deliveredThrough: null });
    } finally {
      failNextReport.on = false;
    }
  });

  it('channelMessages: a failing cursor write answers FAILED with no positions, and the page still stands', async () => {
    const s = await ownSession();
    await seed(2);
    const real = db.$queryRaw.bind(db);
    const spy = vi.spyOn(db, '$queryRaw').mockImplementation(((strings: TemplateStringsArray, ...v: unknown[]) => {
      if (Array.isArray(strings) && strings.join('?').includes('channel_read_states') && strings.join('?').includes('INSERT')) return Promise.reject(new Error('write failed'));
      return (real as any)(strings, ...v);
    }) as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const page = await full(s, { sinceSeq: 0, limit: 20 });
      expect(page.items).toHaveLength(2);
      expect(mark(page)).toEqual({ moved: false, reason: 'FAILED', readPosition: null, deliveredThrough: null });
    } finally {
      spy.mockRestore(); warn.mockRestore(); err.mockRestore();
    }
  });

  it('a cursor raised under an older channel incarnation is not shown as current', async () => {
    const s = await ownSession();
    await seed(3);
    await full(s, { sinceSeq: 0, limit: 20 });
    await db.channel.update({ where: { id: channel.id }, data: { incarnation: { increment: 1 } } });
    expect(mark(await full(s, { sinceSeq: 3, limit: 20 }))).toMatchObject({ readPosition: null });
  });

  it('an unlabelled legacy cursor in a never-recreated channel is reported as stored', async () => {
    const s = await ownSession();
    await seed(5);
    await db.channelReadState.create({ data: { workerId: kit.id, appId: app.id, channelId: channel.id, lastSeenSeq: 5, channelIncarnation: null } });
    expect(mark(await full(s, { sinceSeq: 0, limit: 20 }))).toMatchObject({ reason: 'ALREADY_CURRENT', readPosition: 5 });
  });

  it('an unlabelled legacy cursor after the channel was recreated claims no position', async () => {
    const s = await ownSession();
    await seed(5);
    await db.channelReadState.create({ data: { workerId: kit.id, appId: app.id, channelId: channel.id, lastSeenSeq: 5, channelIncarnation: null } });
    await db.channel.update({ where: { id: channel.id }, data: { incarnation: { increment: 1 } } });
    expect(mark(await full(s, { sinceSeq: 0, limit: 20 })).readPosition).toBeNull();
  });

  it('a contiguous forward read says ADVANCED and where the mark now stands', async () => {
    const s = await ownSession();
    await seed(3);
    const m = mark(await full(s, { sinceSeq: 0, limit: 20 }));
    expect(m).toMatchObject({ moved: true, reason: 'ADVANCED', readPosition: 3 });
  });

  it('a read that ends at or below the mark says ALREADY_CURRENT', async () => {
    const s = await ownSession();
    await seed(3);
    await full(s, { sinceSeq: 0, limit: 20 });
    const m = mark(await full(s, { sinceSeq: 0, limit: 1 }));
    expect(m).toMatchObject({ moved: false, reason: 'ALREADY_CURRENT', readPosition: 3 });
  });

  it('GAP: a sinceSeq past the mark moves nothing and names the mark', async () => {
    const s = await ownSession();
    await seed(5);
    const m = mark(await full(s, { sinceSeq: 3, limit: 20 }));
    expect(m).toMatchObject({ moved: false, reason: 'GAP', readPosition: 0 });
  });

  it('GAP on a mentions read: delivered-through is where it stands', async () => {
    const s = await ownSession();
    await seed(5);
    const m = mark(await mentions(s, { sinceSeq: 3, limit: 20 }));
    expect(m).toMatchObject({ moved: false, reason: 'GAP', readPosition: 0, deliveredThrough: 0 });
  });

  it('a contiguous own mentions read says ADVANCED with delivered-through', async () => {
    const s = await ownSession();
    await seed(2);
    const m = mark(await mentions(s, { sinceSeq: 0, limit: 20 }));
    expect(m).toMatchObject({ moved: true, reason: 'ADVANCED', deliveredThrough: 2 });
  });

  it('beforeSeq: BEFORE_WINDOW', async () => {
    const s = await ownSession();
    await seed(3);
    expect(mark(await full(s, { beforeSeq: 3, sinceSeq: 0, limit: 20 }))).toMatchObject({ moved: false, reason: 'BEFORE_WINDOW', readPosition: 0 });
    expect(mark(await mentions(s, { beforeSeq: 3, sinceSeq: 0, limit: 20 }))).toMatchObject({ moved: false, reason: 'BEFORE_WINDOW' });
  });

  it('a nonzero offset: OFFSET', async () => {
    const s = await ownSession();
    await seed(3);
    expect(mark(await full(s, { sinceSeq: 0, offset: 1, limit: 20 }))).toMatchObject({ moved: false, reason: 'OFFSET', readPosition: 0 });
    expect(mark(await mentions(s, { sinceSeq: 0, offset: 1, limit: 20 }))).toMatchObject({ moved: false, reason: 'OFFSET' });
  });

  it('limit <= 0: NO_LIMIT', async () => {
    const s = await ownSession();
    await seed(3);
    expect(mark(await full(s, { sinceSeq: 0, limit: 0 }))).toMatchObject({ moved: false, reason: 'NO_LIMIT', readPosition: 0 });
    expect(mark(await mentions(s, { sinceSeq: 0, limit: 0 }))).toMatchObject({ moved: false, reason: 'NO_LIMIT' });
  });

  it('a cursor-less newest-page read: CURSORLESS', async () => {
    const s = await ownSession();
    await seed(3);
    expect(mark(await full(s, { limit: 20 }))).toMatchObject({ moved: false, reason: 'CURSORLESS', readPosition: 0 });
    expect(mark(await mentions(s, { limit: 20 }))).toMatchObject({ moved: false, reason: 'CURSORLESS' });
  });

  it('an encrypted channel: ENCRYPTED, and moving back to plaintext moves the mark', async () => {
    const s = await ownSession();
    await mentionOnly();
    await seed(2);
    await db.memory.update({ where: { id: channel.memoryId }, data: { isEncrypted: true } });
    // No session key here, so read past the head: an empty page projects nothing to decrypt, and the read-state path alone decides.
    expect(mark(await mentions(s, { sinceSeq: 99, limit: 20 }))).toMatchObject({ moved: false, reason: 'ENCRYPTED' });
    await db.memory.update({ where: { id: channel.memoryId }, data: { isEncrypted: false } });
    expect(mark(await mentions(s, { sinceSeq: 0, limit: 20 }))).toMatchObject({ moved: true, reason: 'ADVANCED' });
  });

  it('an ALL-relevance ticker covering a full attendance: ALL_TICKER', async () => {
    const s = await ownSession();
    await seed(2);
    const t = await db.ticker.create({ data: { tickCode: 'tick.fixture', id: generateId(), appId: app.id, ownerUserId: manager.id, name: 'All', slug: 'all', cadenceSeconds: 600, anchorAt: new Date(Date.now() - 3600_000) } });
    await db.tickerSubscription.create({ data: { id: generateId(), tickerId: t.id, workerId: kit.id, createdBy: manager.id } });
    expect(mark(await mentions(s, { sinceSeq: 0, limit: 20 }))).toMatchObject({ moved: false, reason: 'ALL_TICKER' });
  });

  it('a team-head or reply filtered read: FILTERED', async () => {
    const s = await ownSession();
    await seed(2);
    expect(mark(await full(s, { sinceSeq: 0, untagged: true, limit: 20 }))).toMatchObject({ moved: false, reason: 'FILTERED' });
  });

  it('advanceReadState false: DEFERRED', async () => {
    const s = await ownSession();
    await seed(2);
    expect(mark(await full(s, { sinceSeq: 0, limit: 20, advanceReadState: false }))).toMatchObject({ moved: false, reason: 'DEFERRED', readPosition: 0 });
  });

  it('no own session: NOT_APPLICABLE, with no mark values', async () => {
    await seed(2);
    const page = await Q.channelMessages({}, { channelRef: channel.id, sinceSeq: 0, limit: 20 }, ctx(manager.id));
    expect(mark(page)).toEqual({ moved: false, reason: 'NOT_APPLICABLE', readPosition: null, deliveredThrough: null });
  });

  it('teamChatMessages reports it too, and a session of another worker reports only its own mark', async () => {
    const s = await ownSession();
    await seed(3);
    const page = await Q.teamChatMessages({}, { appRef: app.id, sinceSeq: 0, limit: 20 }, selfCtx(s));
    expect(mark(page)).toMatchObject({ moved: true, reason: 'ADVANCED', readPosition: 3 });
    const other = await Q.teamChatMessages({}, { appRef: app.id, sinceSeq: 0, limit: 20 }, ctx(manager.id));
    expect(mark(other)).toMatchObject({ reason: 'NOT_APPLICABLE', readPosition: null });
  });

  it('another worker\'s session reports only its own mark', async () => {
    const s = await ownSession();
    await seed(3);
    expect(mark(await full(s, { sinceSeq: 0, limit: 20 }))).toMatchObject({ moved: true, reason: 'ADVANCED', readPosition: 3 });
    const r = await ownSession({ workerId: rook.id });
    // Rook has read nothing: Kit's mark at 3 is never shown to Rook.
    expect(mark(await full(r, { sinceSeq: 2, limit: 20 }))).toMatchObject({ moved: false, reason: 'GAP', readPosition: 0, deliveredThrough: 0 });
  });

  it('a session owned by another user is NOT_APPLICABLE, with no positions', async () => {
    const n = Math.floor(Math.random() * 1_000_000);
    const stranger = await db.user.create({ data: { githubId: 82_000_000 + n, githubUsername: `bt-s-${n}`, roles: ['READER'] }, select: { id: true } });
    const s = await ownSession({ userId: stranger.id });
    await seed(2);
    expect(mark(await full(s, { sinceSeq: 0, limit: 20 }))).toEqual({ moved: false, reason: 'NOT_APPLICABLE', readPosition: null, deliveredThrough: null });
  });

  it('a worker with no readable attendance: NOT_ATTENDING, with no positions', async () => {
    const s = await ownSession();
    await seed(2);
    await db.registerEntry.updateMany({ where: { attendeeWorkerId: kit.id, channelId: channel.id }, data: { role: 'POST' } });
    expect(mark(await full(s, { sinceSeq: 0, limit: 20 }))).toEqual({ moved: false, reason: 'NOT_ATTENDING', readPosition: null, deliveredThrough: null });
  });

  it('a mentions read of someone else: FILTERED', async () => {
    const s = await ownSession();
    await seed(2);
    expect(mark(await full(s, { mentionsRef: rook.id, sinceSeq: 0, limit: 20 }))).toMatchObject({ moved: false, reason: 'FILTERED' });
  });

  it('a reply window: FILTERED', async () => {
    const s = await ownSession();
    await seed(2);
    expect(mark(await full(s, { sinceSeq: 0, limit: 20, replyToSeq: 1 }))).toMatchObject({ moved: false, reason: 'FILTERED' });
  });

  it('a team-head window is FILTERED and moves nothing', async () => {
    const s = await ownSession();
    await seed(3);
    // A team-head ref is checked against the channel's heads before the page is read, so the report is asked directly.
    const m = await reportOwnChannelRead(selfCtx(s), { channelId: channel.id, capturedHead: 3, sinceSeq: 0, teamHeadRef: 'x', expectedIncarnation: null, page: { items: [{ seq: 1 }], total: 1 } });
    expect(m).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0 });
  });

  it('a failing standing read keeps the decided reason and reports no positions', async () => {
    const s = await ownSession();
    await seed(3);
    const real = db.$queryRaw.bind(db);
    const spy = vi.spyOn(db, '$queryRaw').mockImplementation(((strings: TemplateStringsArray, ...v: unknown[]) => {
      if (Array.isArray(strings) && strings.join('?').includes('AS has_row')) return Promise.reject(new Error('boom'));
      return (real as any)(strings, ...v);
    }) as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(mark(await full(s, { sinceSeq: 0, limit: 20, advanceReadState: false }))).toEqual({ moved: false, reason: 'DEFERRED', readPosition: null, deliveredThrough: null });
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it('a removed channel reports no positions even though a cursor is stored', async () => {
    const s = await ownSession();
    await seed(3);
    await db.channelReadState.create({ data: { workerId: kit.id, appId: app.id, channelId: channel.id, lastSeenSeq: 2, channelIncarnation: 1 } });
    await db.channel.update({ where: { id: channel.id }, data: { deletedAt: new Date() } });
    const m = await reportOwnChannelRead(selfCtx(s), { channelId: channel.id, capturedHead: 3, sinceSeq: 2, expectedIncarnation: null, page: { items: [{ seq: 3 }], total: 1 } });
    expect(m).toEqual({ moved: false, reason: 'NOT_ATTENDING', readPosition: null, deliveredThrough: null });
  });

  describe('#8520 a stored position under another or unknown incarnation label', () => {
    const recreate = () => db.channel.update({ where: { id: channel.id }, data: { incarnation: { increment: 1 } } });
    const row = (lastSeenSeq: number, channelIncarnation: number | null) =>
      db.channelReadState.create({ data: { workerId: kit.id, appId: app.id, channelId: channel.id, lastSeenSeq, channelIncarnation } });
    const deferred = (s: { id: string }) => full(s, { sinceSeq: 0, limit: 20, advanceReadState: false });

    it.each([
      ['no label, channel recreated', null, true],
      ['an old label, channel recreated', 1, true],
      ['the current label', 1, false],
    ])('a stored 0 with %s reports 0 (a check records no position)', async (_name, label, recreated) => {
      const s = await ownSession();
      await seed(3);
      await row(0, label);
      if (recreated) await recreate();
      expect(mark(await deferred(s))).toMatchObject({ moved: false, reason: 'DEFERRED', readPosition: 0 });
    });

    it('a stored 3 with an old label stays unknown (null), and its reason is still reported', async () => {
      const s = await ownSession();
      await seed(3);
      await row(3, 1);
      await recreate();
      expect(mark(await deferred(s))).toMatchObject({ moved: false, reason: 'DEFERRED', readPosition: null });
    });

    it('the position a recreated channel restores: a new message read from 0 relabels the cursor', async () => {
      const s = await ownSession();
      await seed(3);
      await full(s, { sinceSeq: 0, limit: 20 });
      await recreate();
      expect(mark(await full(s, { sinceSeq: 3, limit: 20 }))).toMatchObject({ readPosition: null });
      await say('@kit after', { mentions: ['kit'] });
      const after = mark(await full(s, { sinceSeq: 0, limit: 20 }));
      expect(after).toMatchObject({ moved: true, reason: 'ADVANCED' });
      expect(after.readPosition).toBeGreaterThan(0);
      expect(mark(await full(s, { sinceSeq: 0, limit: 1 }))).toMatchObject({ reason: 'ALREADY_CURRENT', readPosition: after.readPosition });
    });

    it('the unknown position is said so on the text line, a GAP names sinceSeq 0, and no cause is claimed when nothing was read', () => {
      const gap = describeReadMark({ moved: false, reason: 'GAP', readPosition: null, deliveredThrough: 0 });
      expect(gap).toMatch(/read position unknown, delivered-through #0/);
      expect(gap).toMatch(/another incarnation/);
      // Neither position read (a failed standing read, a gone channel row): no cause is claimed.
      const none = describeReadMark({ moved: false, reason: 'GAP', readPosition: null, deliveredThrough: null });
      expect(none).toMatch(/positions could not be read/);
      expect(none).toMatch(/sinceSeq 0/);
      expect(none).not.toMatch(/another incarnation/);
      expect(gap).toMatch(/sinceSeq 0/);
      expect(gap).not.toMatch(/sinceSeq set to the read position/);
      expect(describeReadMark({ moved: false, reason: 'DEFERRED', readPosition: null, deliveredThrough: 0 })).toMatch(/read position unknown/);
      expect(describeReadMark({ moved: false, reason: 'NOT_APPLICABLE', readPosition: null, deliveredThrough: null })).not.toMatch(/unknown|could not be read/);
    });

    it('a stored 3 with no label after a recreate stays null, beside another worker\'s and another channel\'s 0 rows', async () => {
      const s = await ownSession();
      await seed(3);
      await row(3, null);
      await db.channelReadState.create({ data: { workerId: rook.id, appId: app.id, channelId: channel.id, lastSeenSeq: 0, channelIncarnation: null } });
      const other = await ensureChannelWithRoot(db, { memoryId: channel.memoryId, loc: 'chats:other', name: 'other', createdBy: manager.id });
      await db.channelReadState.create({ data: { workerId: kit.id, appId: app.id, channelId: other.channel.id, lastSeenSeq: 0, channelIncarnation: null } });
      await recreate();
      expect(mark(await deferred(s))).toMatchObject({ reason: 'DEFERRED', readPosition: null });
    });

    it('delivered-through is this worker\'s own row for this channel and incarnation, and a recreated channel starts again at 0', async () => {
      const s = await ownSession();
      await seed(3);
      await db.workerDeliveryChannel.create({ data: { workerId: rook.id, channelId: channel.id, channelIncarnation: 1, deliveredThroughSeq: 7, deliveredAt: new Date() } });
      expect(mark(await deferred(s))).toMatchObject({ reason: 'DEFERRED', deliveredThrough: 0 });
      await db.workerDeliveryChannel.create({ data: { workerId: kit.id, channelId: channel.id, channelIncarnation: 1, deliveredThroughSeq: 2, deliveredAt: new Date() } });
      expect(mark(await deferred(s))).toMatchObject({ deliveredThrough: 2 });
      await recreate();
      expect(mark(await deferred(s))).toMatchObject({ deliveredThrough: 0 });
    });
  });

  describe('a read pinned to the channel incarnation (expectedIncarnation)', () => {
    const stored = async () => (await db.channelReadState.findFirst({ where: { workerId: kit.id, channelId: channel.id } }))?.lastSeenSeq ?? 0;
    const pinned = (s: { id: string }, args: Record<string, unknown>) => full(s, { expectedIncarnation: 1, ...args });

    it('ADVANCED, and the report equals the stored cursor', async () => {
      const s = await ownSession();
      await seed(3);
      const m = mark(await pinned(s, { sinceSeq: 0, limit: 20 }));
      expect(m).toMatchObject({ moved: true, reason: 'ADVANCED', readPosition: 3 });
      expect(await stored()).toBe(3);
    });

    it('GAP moves nothing', async () => {
      const s = await ownSession();
      await seed(5);
      expect(mark(await pinned(s, { sinceSeq: 3, limit: 20 }))).toMatchObject({ moved: false, reason: 'GAP', readPosition: 0 });
      expect(await stored()).toBe(0);
    });

    it('DEFERRED moves nothing', async () => {
      const s = await ownSession();
      await seed(3);
      expect(mark(await pinned(s, { sinceSeq: 0, limit: 20, advanceReadState: false }))).toMatchObject({ moved: false, reason: 'DEFERRED', readPosition: 0 });
      expect(await stored()).toBe(0);
    });

    it('an unfiltered limit 0 pinned read says NO_LIMIT and moves nothing (the window rule, not the filter)', async () => {
      const s = await ownSession();
      await seed(3);
      expect(mark(await pinned(s, { sinceSeq: 0, limit: 0 }))).toMatchObject({ moved: false, reason: 'NO_LIMIT', readPosition: 0 });
      expect(await stored()).toBe(0);
    });

    it('a filtered pinned read by a lapsed own session resumes it, as an unfiltered one does, and moves no position', async () => {
      const s = await ownSession();
      await seed(3);
      await db.worker.update({ where: { id: kit.id }, data: { heldByUserId: manager.id, heldAt: new Date() } });
      const sessionRow = () => db.session.findUniqueOrThrow({ where: { id: s.id }, select: { startedAt: true, updatedAt: true } });
      const { startedAt, updatedAt } = await sessionRow();
      vi.useFakeTimers({ toFake: ['Date'] }); // nobody drove the session for 30 hours: lapsed, resumable by its own read
      try {
        vi.setSystemTime(new Date(startedAt.getTime() + 30 * 3_600_000));
        expect(mark(await pinned(s, { sinceSeq: 0, limit: 20, untagged: true }))).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0 });
      } finally { vi.useRealTimers(); }
      expect((await sessionRow()).updatedAt!.getTime()).toBeGreaterThan(updatedAt!.getTime());
      expect(await stored()).toBe(0);
    });

    it('a reply window is FILTERED and moves nothing', async () => {
      const s = await ownSession();
      await seed(3);
      expect(mark(await pinned(s, { sinceSeq: 0, limit: 20, replyToSeq: 1 }))).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0 });
      expect(await stored()).toBe(0);
    });

    // #8565 (cor:dmo:090:06, cor:agt:080:16, cor:agt:080:04): a pinned read of a FILTERED window moves no mark, as the unpinned path never did.
    // The page is still returned and the read still counts as a check (session check / revive and the check stamp stay).
    it('an untagged window on the pinned path is FILTERED and moves nothing', async () => {
      const s = await ownSession();
      await seed(3);
      const m = mark(await pinned(s, { sinceSeq: 0, limit: 20, untagged: true }));
      expect(m).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0 });
      expect(await stored()).toBe(0);
    });

    it('untagged false (tagged messages only) is a filter too: FILTERED, nothing moves', async () => {
      const s = await ownSession();
      await seed(3);
      const page = await pinned(s, { sinceSeq: 0, limit: 20, untagged: false });
      expect(mark(page)).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0 });
      expect(await stored()).toBe(0);
    });

    const teamHeadFilters: Array<[string, Partial<Parameters<typeof reportOwnChannelRead>[1]>]> = [['teamHeadRef', { teamHeadRef: 'x' }], ['teamHeadRefs', { teamHeadRefs: ['x'] }]];
    it.each(teamHeadFilters)('a %s window on the pinned path is FILTERED and moves nothing', async (_n, extra) => {
      const s = await ownSession();
      await seed(3);
      const args: Parameters<typeof reportOwnChannelRead>[1] = { channelId: channel.id, capturedHead: 3, sinceSeq: 0, expectedIncarnation: 1, page: { items: [{ seq: 1 }], total: 1 }, ...extra };
      const m = await reportOwnChannelRead(selfCtx(s), args);
      expect(m).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0 });
      expect(await stored()).toBe(0);
    });

    it('own mentions plus a tag filter on the pinned path: FILTERED, neither the read position nor delivered-through moves', async () => {
      const s = await ownSession();
      await seed(3);
      const page = await mentions(s, { expectedIncarnation: 1, sinceSeq: 0, limit: 20, untagged: true });
      expect(mark(page)).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0, deliveredThrough: 0 });
      expect(await stored()).toBe(0);
    });

    it('a filtered pinned read still counts as a check: the check stamp is made and no position moves', async () => {
      const s = await ownSession();
      await seed(3);
      const rowOf = () => db.channelReadState.findFirst({ where: { workerId: kit.id, channelId: channel.id } });
      expect(await rowOf()).toBeNull(); // nothing before the read, so a row below is the read's own stamp
      await pinned(s, { sinceSeq: 0, limit: 20, untagged: true });
      const row = await rowOf();
      expect(row).not.toBeNull();
      expect(row!.lastCheckedAt).not.toBeNull();
      expect(row!.lastSeenSeq).toBe(0);
    });

    it('a filtered own-mentions pinned read also counts as a check, and moves no position', async () => {
      const s = await ownSession();
      await seed(3);
      const rowOf = () => db.channelReadState.findFirst({ where: { workerId: kit.id, channelId: channel.id } });
      expect(await rowOf()).toBeNull(); // nothing before the read, so a row below is the read's own stamp
      await mentions(s, { expectedIncarnation: 1, sinceSeq: 0, limit: 20, untagged: true });
      const row = await rowOf();
      expect(row).not.toBeNull();
      expect(row!.lastCheckedAt).not.toBeNull();
      expect(row!.lastSeenSeq).toBe(0);
    });

    it('the fence still decides first: a filtered pinned read under a stale incarnation is refused, on the channel and the mentions branch, and moves nothing', async () => {
      const s = await ownSession();
      await seed(3);
      await db.channel.update({ where: { id: channel.id }, data: { incarnation: { increment: 1 } } });
      await expect(pinned(s, { sinceSeq: 0, limit: 20, untagged: true })).rejects.toMatchObject({ extensions: { code: 'CHANNEL_INCARNATION_CHANGED' } });
      await expect(mentions(s, { expectedIncarnation: 1, sinceSeq: 0, limit: 20, untagged: true })).rejects.toMatchObject({ extensions: { code: 'CHANNEL_INCARNATION_CHANGED' } });
      expect(await stored()).toBe(0);
      // No cursor and no check stamp either: the SDL promises "no cursor, check stamp or session resume applied".
      expect(await db.channelReadState.findFirst({ where: { workerId: kit.id, channelId: channel.id } })).toBeNull();
    });

    it('a reply window on the own-mentions pinned branch is FILTERED and moves nothing', async () => {
      const s = await ownSession();
      await seed(3);
      expect(mark(await mentions(s, { expectedIncarnation: 1, sinceSeq: 0, limit: 20, replyToSeq: 1 }))).toMatchObject({ moved: false, reason: 'FILTERED', readPosition: 0, deliveredThrough: 0 });
      expect(await stored()).toBe(0);
    });

    it('a filtered window that a window rule would also refuse reports FILTERED, as on the unpinned path', async () => {
      const s = await ownSession();
      await seed(3);
      const unpinned = mark(await full(s, { sinceSeq: 0, limit: 0, untagged: true }));
      expect(unpinned).toMatchObject({ moved: false, reason: 'FILTERED' });
      expect(mark(await pinned(s, { sinceSeq: 0, limit: 0, untagged: true }))).toMatchObject({ moved: false, reason: 'FILTERED' });
    });

    it('a plain own-mentions pinned read still advances, with delivered-through', async () => {
      const s = await ownSession();
      await seed(3);
      expect(mark(await mentions(s, { expectedIncarnation: 1, sinceSeq: 0, limit: 20 }))).toMatchObject({ moved: true, reason: 'ADVANCED', readPosition: 0, deliveredThrough: 3 });
      expect(await stored()).toBe(0); // an own-mentions read moves delivered-through only; the read cursor is the unfiltered read's
    });
  });

  it('describeReadMark names the sinceSeq for a gap and prints no position it does not have', () => {
    expect(describeReadMark({ moved: false, reason: 'GAP', readPosition: 4, deliveredThrough: 6 })).toMatch(/sinceSeq.*read position #4, delivered-through #6/);
    const na = describeReadMark({ moved: false, reason: 'NOT_APPLICABLE', readPosition: null, deliveredThrough: null });
    expect(na).toMatch(/^read mark NOT_APPLICABLE:/);
    expect(na).not.toMatch(/#\d/);
  });
});
