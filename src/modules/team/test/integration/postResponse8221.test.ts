/**
 * #8221 (QXR = B; cor:agt:100:03, cor:agt:100:01): a worker's own post to the App's team channel is a RESPONSE to its
 * delivered wake (`worker_delivery_ticks.responded_at`) and nothing else. It is not a check: `last_checked_at`, the read
 * cursor, the mention watermark and the unread count stay as they were, and a worker that only posts still gets its
 * `read-team-channel` tick. Delivered rows are seeded directly, as in workerCheckStatus3509.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { loadWorkerCheckStatuses } from '../../../platform/lib/workerCheckStatus.js';
import { stampChannelCheck, stampChannelResponse } from '../../../platform/lib/channelReadState.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { evaluateDarkWorkers } from '../../lib/agentTasks/darkWorker.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const MIN = 60_000;
const T0 = new Date();
const at = (m: number) => new Date(T0.getTime() + m * MIN);

let org: { id: string; urn: string };
let app: { id: string };
let user: { id: string };
let agent: { id: string };
let memory: { id: string };
let team: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let other: { id: string };
let worker: { id: string };
let session: { id: string };

/**
 * #8323: every github_id this file draws goes through here. `users.github_id` is unique and one test makes up to two
 * users besides the shared one, so the draws for the three kinds must not be able to meet whatever the random source
 * returns.
 */
const GITHUB_ID_BASE = { user: 822_000, admin: 823_000, stranger: 824_000 } as const; // 1000 apart: the ranges are disjoint
const githubId = (who: keyof typeof GITHUB_ID_BASE) => GITHUB_ID_BASE[who] + Math.floor(Math.random() * 1000);

const ctx = (extra: Partial<Context> = {}): Context => ({ db, userId: user.id, roles: ['READER'], ...extra }) as Context;
const answer = async (p: Promise<unknown>) => {
  try { await p; return { code: 'RESOLVED' }; } catch (e: any) { return { code: e.extensions?.code as string, message: e.message as string }; }
};

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'o8221', urn: `o8221-${suffix}.com` } });
  user = await db.user.create({ data: { id: generateId(), githubId: githubId('user'), githubUsername: `u8221-${suffix}`, roles: ['READER'] } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Eng', urn: `${org.urn}:eng`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: app.id });
  team = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  other = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:other', name: 'other', createdBy: user.id })).channel;
  worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Liam', slug: 'liam', role: 'engineer', heldByUserId: user.id, heldAt: new Date() },
    select: { id: true },
  });
  await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: team.id, attendeeWorkerId: worker.id, role: 'BOTH' } });
  session = await db.session.create({ data: { id: generateId(), appId: app.id, userId: user.id, workerId: worker.id, agentId: agent.id, type: 'DEVELOPER', startedAt: at(-12), updatedAt: new Date() } });
  await db.agentTask.create({ data: { appId: app.id, title: 'T', ownerUserId: user.id, assigneeWorkerId: worker.id, assignedAt: at(-12) } });
});

async function ticker(cadenceMinutes: number, over: Record<string, unknown> = {}) {
  const t = await db.ticker.create({ data: { tickCode: 'tick.fixture', id: generateId(), appId: app.id, ownerUserId: user.id, name: `T${cadenceMinutes}-${generateId().slice(-6)}`, slug: `t${cadenceMinutes}-${generateId().slice(-4)}`, cadenceSeconds: cadenceMinutes * 60, anchorAt: at(-600), ...over } });
  await db.tickerSubscription.create({ data: { tickerId: t.id, workerId: worker.id } });
  return t;
}
const delivered = (tickerId: string, minutes: number) =>
  db.workerDeliveryTick.upsert({
    where: { workerId_tickerId: { workerId: worker.id, tickerId } },
    create: { workerId: worker.id, tickerId, lastAckedTick: 1, ackedAt: at(minutes), ackedByUserId: user.id },
    update: { lastAckedTick: 1, ackedAt: at(minutes), respondedAt: null },
  });
const responded = (tickerId: string) => db.$queryRaw<Array<{ r: Date | null }>>`SELECT responded_at AS r FROM worker_delivery_ticks WHERE worker_id = ${worker.id} AND ticker_id = ${tickerId}`.then((r) => r[0]?.r ?? null);
const status = async (now: Date) => (await loadWorkerCheckStatuses(db, { appId: app.id, teamChannelId: team.id, now })).get(worker.id)!.status;
const alarms = () => db.agentTeamEvent.findMany({ where: { subjectWorkerId: worker.id, type: 'alarm.dark-worker' } });
const readState = () => db.$queryRaw<unknown[]>`SELECT * FROM channel_read_states WHERE worker_id = ${worker.id} ORDER BY channel_id`;
const postTeam = (sessionRef: string | null, c: Context = ctx()) => M.createTeamChatMessage({}, { appRef: app.id, body: `hello ${generateId().slice(-6)}`, sessionRef }, c);
const postChannel = (channelId: string, sessionRef: string | null, c: Context = ctx()) => M.createChannelMessage({}, { channelRef: channelId, body: `hello ${generateId().slice(-6)}`, sessionRef }, c);

describe('#8323: the three github_id draws cannot collide', () => {
  it('distinct ids for the shared user, the admin and the stranger, even when the draws land on the same value', async () => {
    // On the old overlapping ranges these three draws all give 823_000 (CI run 51483057997 hit P2002 the same way).
    const draws = [0.9, 0.2, 0.1];
    const random = vi.spyOn(Math, 'random').mockImplementation(() => draws.shift() ?? 0.5);
    let ids: number[];
    try {
      ids = [githubId('user'), githubId('admin'), githubId('stranger')];
    } finally {
      random.mockRestore();
    }
    expect(new Set(ids).size).toBe(3);
    const created = await answer((async () => {
      await db.user.update({ where: { id: user.id }, data: { githubId: ids[0] } });
      for (const [i, id] of [ids[1], ids[2]].entries()) {
        await db.user.create({ data: { id: generateId(), githubId: id, githubUsername: `c8323-${i}-${generateId().slice(-6)}`, roles: ['READER'] } });
      }
    })());
    expect(created.code).toBe('RESOLVED');
  });
});

describe('#8221 acceptance 1: the worker\'s own post fills responded_at', () => {
  it('createTeamChatMessage through the worker\'s own live session', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    expect(await responded(t.id)).toBeNull();
    expect((await answer(postTeam(session.id))).code).toBe('RESOLVED');
    expect(await responded(t.id)).not.toBeNull();
  });
  it('createChannelMessage to the team channel', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    expect((await answer(postChannel(team.id, session.id))).code).toBe('RESOLVED');
    expect(await responded(t.id)).not.toBeNull();
  });
  it('a ticker that names the team channel responds; one that names only another channel does not', async () => {
    const covers = await ticker(30, { channelIds: [team.id] });
    const elsewhere = await ticker(30, { channelIds: [other.id] });
    await delivered(covers.id, -10);
    await delivered(elsewhere.id, -10);
    await postTeam(session.id);
    expect(await responded(covers.id)).not.toBeNull();
    expect(await responded(elsewhere.id)).toBeNull();
  });
});

describe('#8221 acceptance 2: nothing else records a response', () => {
  it('a person\'s post (no session, as themselves) records nothing', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    expect((await answer(postTeam(null))).code).toBe('RESOLVED');
    expect(await responded(t.id)).toBeNull();
  });
  it('a post to a channel that is not the App\'s team channel records nothing', async () => {
    const t = await ticker(30, { channelIds: [other.id] });
    await delivered(t.id, -10);
    expect((await answer(postChannel(other.id, session.id))).code).toBe('RESOLVED');
    expect(await responded(t.id)).toBeNull();
  });
  it('a post through a session that is not the worker\'s own live one is refused and records nothing', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    const stranger = await db.user.create({ data: { id: generateId(), githubId: githubId('stranger'), githubUsername: `s8221-${generateId().slice(-6)}`, roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: stranger.id, role: 'ADMIN' } });
    await db.appMember.create({ data: { appId: app.id, userId: stranger.id, role: 'member' } });
    expect((await answer(postTeam(session.id, ctx({ userId: stranger.id })))).code).not.toBe('RESOLVED');
    await db.session.update({ where: { id: session.id }, data: { endedAt: new Date() } });
    expect((await answer(postTeam(session.id))).code).not.toBe('RESOLVED');
    expect(await responded(t.id)).toBeNull();
  });
  it('a platform admin posting through the worker\'s session does not answer the worker\'s wake', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    const admin = await db.user.create({ data: { id: generateId(), githubId: githubId('admin'), githubUsername: `a8221-${generateId().slice(-6)}`, roles: ['ADMIN'] } });
    expect((await answer(postTeam(session.id, ctx({ userId: admin.id, roles: ['ADMIN'] })))).code).toBe('RESOLVED');
    expect(await responded(t.id)).toBeNull();
  });
  it('a retired worker\'s session is refused and records nothing', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    await db.worker.update({ where: { id: worker.id }, data: { retiredAt: new Date() } });
    expect((await answer(postTeam(session.id))).code).toBe('WORKER_RETIRED');
    expect(await responded(t.id)).toBeNull();
  });
  it('stampChannelResponse itself refuses a retired worker and a channel that is not the team channel', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    expect(await stampChannelResponse(db, worker.id, other.id)).toBe(false);
    await db.worker.update({ where: { id: worker.id }, data: { retiredAt: new Date() } });
    expect(await stampChannelResponse(db, worker.id, team.id)).toBe(false);
    expect(await responded(t.id)).toBeNull();
  });
  it('a post by another worker of the App does not answer this worker\'s wake', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    const peer = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Rook', slug: 'rook', role: 'engineer', heldByUserId: user.id, heldAt: new Date() } });
    const peerSession = await db.session.create({ data: { id: generateId(), appId: app.id, userId: user.id, workerId: peer.id, agentId: agent.id, type: 'DEVELOPER', startedAt: at(-12), updatedAt: new Date() } });
    expect((await answer(postTeam(peerSession.id))).code).toBe('RESOLVED');
    expect(await responded(t.id)).toBeNull();
  });
});

describe('#8221 acceptance 3: a post changes nothing else', () => {
  it('last_checked_at, the read cursor, the mention watermark and the unread count are as before', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    await stampChannelCheck(db, worker.id, team.id); // a row exists, with a known check time
    await db.$executeRaw`UPDATE worker_delivery_ticks SET responded_at = NULL WHERE worker_id = ${worker.id}`;
    const before = await readState();
    expect(before).toHaveLength(1);
    await postTeam(session.id);
    expect(await responded(t.id)).not.toBeNull();
    // #8679: the post also stamps `last_responded_at`, and that is the only column of the row it changes.
    const after = await readState();
    expect(after).toHaveLength(1);
    expect((after[0] as any).last_responded_at).not.toBeNull();
    expect({ ...(after[0] as object), last_responded_at: null }).toEqual({ ...(before[0] as object), last_responded_at: null });
  });
  it('a worker with no read-state row gets one from a post: seq 0, never checked, only last_responded_at set (#8679)', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    await postTeam(session.id);
    const rows = await readState() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel_id: team.id, last_seen_seq: 0, last_checked_at: null, channel_incarnation: null });
    expect(rows[0].last_responded_at).not.toBeNull();
  });
});

describe('#8221 acceptance 4: an OVERDUE worker that posts is OK, with no dark-worker alarm for that wake', () => {
  it('OVERDUE, then a post: OK and no alarm', async () => {
    const t = await ticker(30);
    await delivered(t.id, -10);
    expect(await status(at(0))).toBe('OVERDUE');
    await postTeam(session.id);
    expect(await status(new Date(Date.now() + 1000))).toBe('OK');
    await evaluateDarkWorkers(db, new Date(Date.now() + 1000));
    expect(await alarms()).toHaveLength(0);
  });
});

describe('#8221 acceptance 5: a worker that only posts still gets its read-team-channel tick', () => {
  it('an unread mention and a post (no read): the tick is still due', async () => {
    await ticker(10, { reasons: ['read-team-channel'], anchorAt: new Date(Date.now() - 3600_000) });
    await db.workerWakeSettings.create({ data: { workerId: worker.id, mentions: 'OFF' } });
    const enc = await getMemoryEncryptionInfo(db, team.memoryId);
    await appendChatMessage(db, { id: team.chatRootNodeId, memoryId: team.memoryId, loc: team.loc }, enc, async ({ tx, seq, msgNum }) =>
      tx.node.create({ data: { id: generateId(), memoryId: team.memoryId, loc: `${team.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: team.id, content: 'ping', data: { mentions: ['liam'] } } }),
      { asChannel: true });
    await postTeam(session.id);
    const page = await Q.dueWakes({}, { appRef: app.id }, ctx());
    const wake = page.wakes.find((w: any) => w.worker.id === worker.id);
    expect(wake?.reasons.map((r: any) => r.kind)).toContain('TICK');
    // The contrast: a check (a read) is what removes the tick, a post is not one.
    await stampChannelCheck(db, worker.id, team.id);
    const after = await Q.dueWakes({}, { appRef: app.id }, ctx());
    expect(after.wakes.find((w: any) => w.worker.id === worker.id)?.reasons.map((r: any) => r.kind) ?? []).not.toContain('TICK');
  });
});
