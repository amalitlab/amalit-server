/**
 * #1616 (QHR = A, Holger 2026-12-15): every chat read reports whether the caller's OWN read mark moved and, if not,
 * why and where it stands. One probe per case the gate lists: gap, beforeSeq, offset, limit <= 0, cursor-less,
 * encrypted, ALL-relevance ticker, plus the answer for a read with no own session (NOT_APPLICABLE).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { idleWindowMsFor } from '../../../../../shared/lib/sessionIdleWindow.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { appendChatMessage } from '../../../lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { joinHostForKey } from '../../../../team/test/agentTeamHost.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return (e as GraphQLError).extensions?.code as string;
  }
  return undefined;
}

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let otherApp: { id: string };
let agentId: string;
let manager: { id: string };
let kit: { id: string; name: string };
let rook: { id: string; name: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let hostKey: { id: string };   // attention:deliver + host:operate(orca1)
let otherHostKey: { id: string }; // attention:deliver + host:operate(orca2)
let bareKey: { id: string };   // attention:deliver only
let opOnlyKey: { id: string }; // host:operate only
let foreignKey: { id: string };

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }, appId = app.id, extra: Partial<Context> = {}): Context =>
  ({ db, appId, appKeyId: k.id, organizationId: org.id, roles: [], ...extra }) as Context;
const read = (k: { id: string }, extra: Record<string, unknown> = {}, appId = app.id) =>
  Q.deliveryBatches({}, { appRef: appId, ...extra }, keyCtx(k, appId));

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
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
  kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Kit', slug: 'kit' }, select: { id: true, name: true } });
  rook = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Rook', slug: 'rook' }, select: { id: true, name: true } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  for (const w of [kit, rook]) await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w.id, role: 'BOTH' } });
  hostKey = await mkKey(app.id, 'orca1');
  otherHostKey = await mkKey(app.id, 'orca2');
  bareKey = await mkKey(app.id, 'bare');
  opOnlyKey = await mkKey(app.id, 'op-only');
  foreignKey = await mkKey(otherApp.id, 'foreign');
  // #5259: a host key is granted only for a host joined to the App.
  const grant = async (k: { id: string }, scope: string, hostId?: string) => {
    if (hostId) await joinHostForKey(db, k.id, hostId);
    return M.grantAppKeyScope({}, { id: k.id, scope, ...(hostId ? { hostId } : {}) }, ctx(manager.id));
  };
  await grant(hostKey, 'attention:deliver'); await grant(hostKey, 'host:operate', 'orca1');
  await grant(otherHostKey, 'attention:deliver'); await grant(otherHostKey, 'host:operate', 'orca2');
  await grant(bareKey, 'attention:deliver');
  await grant(opOnlyKey, 'host:operate', 'orca1');
  // orca1 launches Kit only; orca2 launches Rook only.
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 60, workers: [{ worker: kit.id, family: 'claude', worktrees: [] }] } }, keyCtx(hostKey));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 2', pollIntervalSeconds: 60, workers: [{ worker: rook.id, family: 'claude', worktrees: [] }] } }, keyCtx(otherHostKey));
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
});
