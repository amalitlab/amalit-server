/**
 * #8679 (#8656 item 4; cor:agt:100:03): on the timer path a delivered wake is answered by a check, or by the worker's own
 * post to its App's team channel through its own live session, at or after the delivery. A person's post as the worker
 * (`asMe`, no sessionRef) does not count, and a post is not a check (cor:agt:100:01). The post is recorded in
 * `channel_read_states.last_responded_at`, written only by `stampChannelResponse`; `waitingOnly` reads it beside
 * `last_checked_at`. Delivered wakes are seeded as `WorkerWakeAck` rows, as in darkWorkerWaiting8598.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { stampChannelCheck, stampChannelResponse } from '../../../platform/lib/channelReadState.js';
import { evaluateDarkWorkers } from '../../lib/agentTasks/darkWorker.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const MIN = 60_000;
const T0 = new Date();
const at = (m: number) => new Date(T0.getTime() + m * MIN);
/** 31 minutes on from the real clock: a post made now is before it, the settings timer is still OVERDUE. */
const later = () => new Date(Date.now() + 31 * MIN);

let org: { id: string; urn: string };
let app: { id: string };
let user: { id: string };
let agent: { id: string };
let team: { id: string };
let other: { id: string };
let worker: { id: string };
let session: { id: string };

const ctx = (): Context => ({ db, userId: user.id, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'o8679', urn: `o8679-${suffix}.com` } });
  user = await db.user.create({ data: { id: generateId(), email: `${suffix}@post8679.test`, roles: ['READER'] } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Eng', urn: `${org.urn}:eng`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  team = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: app.id })).channel;
  other = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:other', name: 'other', createdBy: user.id })).channel;
  worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Liam', slug: 'liam', role: 'engineer', heldByUserId: user.id, heldAt: new Date() },
    select: { id: true },
  });
  await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: team.id, attendeeWorkerId: worker.id, role: 'BOTH' } });
  session = await db.session.create({ data: { id: generateId(), appId: app.id, userId: user.id, workerId: worker.id, agentId: agent.id, type: 'DEVELOPER', startedAt: at(-120), updatedAt: at(-90) } });
  // Only waiting (every open task blocked) and past the settings timer, so the timer's OVERDUE is what the wake decides.
  await db.agentTask.create({ data: { appId: app.id, title: 'T', ownerUserId: user.id, assigneeWorkerId: worker.id, assignedAt: at(-60), blocked: true } });
});

const delivered = (m: number) => db.workerWakeAck.create({ data: { workerId: worker.id, wakeKey: generateId(), ackedAt: at(m) } });
const postTeam = (sessionRef: string | null) => M.createTeamChatMessage({}, { appRef: app.id, body: `hello ${generateId().slice(-6)}`, sessionRef }, ctx());
const rows = () => db.$queryRaw<Array<Record<string, unknown>>>`SELECT * FROM channel_read_states WHERE worker_id = ${worker.id} ORDER BY channel_id`;
const reasons = async () =>
  (await db.agentTeamEvent.findMany({ where: { subjectWorkerId: worker.id, type: 'alarm.dark-worker' } })).map((e) => (e.payload as { reason: string }).reason);

describe('#8679 acceptance: a post through the worker\'s own live session answers a delivered wake (timer path)', () => {
  it('posted after the delivery: no episode', async () => {
    await delivered(-10);
    await postTeam(session.id);
    expect(await evaluateDarkWorkers(db, later())).toEqual([]);
    expect(await db.darkWorkerEpisode.count()).toBe(0);
  });

  it('posted before the delivery: an overdue episode', async () => {
    await postTeam(session.id);
    await delivered(1); // after the post, and older than the 5 minute slack at the evaluation time
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1);
    expect(await reasons()).toEqual(['overdue']);
  });

  it('a person posting as the worker (asMe, no sessionRef) after the delivery: an overdue episode', async () => {
    await delivered(-10);
    await postTeam(null);
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1);
    expect(await reasons()).toEqual(['overdue']);
  });

  it('no post and no check: an overdue episode (the control)', async () => {
    await delivered(-10);
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1);
  });

  it('a post to a channel that is not the team channel does not answer', async () => {
    await delivered(-10);
    await M.createChannelMessage({}, { channelRef: other.id, body: 'hi', sessionRef: session.id }, ctx());
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1);
  });

  it('a post by another worker of the App does not answer this worker\'s wake', async () => {
    await delivered(-10);
    const peer = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Rook', slug: 'rook', role: 'engineer', heldByUserId: user.id, heldAt: new Date() } });
    const peerSession = await db.session.create({ data: { id: generateId(), appId: app.id, userId: user.id, workerId: peer.id, agentId: agent.id, type: 'DEVELOPER', startedAt: at(-120), updatedAt: new Date() } });
    await postTeam(peerSession.id);
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1);
  });

  it('the later of a check and a post decides: a post after the delivery answers it though the last check came before', async () => {
    await db.channelReadState.create({ data: { workerId: worker.id, appId: app.id, channelId: team.id, lastSeenSeq: 0, lastCheckedAt: at(-40) } });
    await delivered(-10);
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1); // the check is older than the delivery
    await db.$executeRaw`DELETE FROM dark_worker_episodes WHERE worker_id = ${worker.id}`;
    await postTeam(session.id);
    expect(await evaluateDarkWorkers(db, later())).toEqual([]);
  });

  it('a post older than the delivery does not answer it even with an older check', async () => {
    await db.channelReadState.create({ data: { workerId: worker.id, appId: app.id, channelId: team.id, lastSeenSeq: 0, lastCheckedAt: at(-40) } });
    await postTeam(session.id);
    await delivered(1);
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1);
  });
});

describe('#8679 the record: channel_read_states.last_responded_at', () => {
  it('a post stamps it on a worker with no row: a row at seq 0, never checked, and no read position', async () => {
    expect(await rows()).toEqual([]);
    await postTeam(session.id);
    const [row] = await rows();
    expect(row).toMatchObject({ channel_id: team.id, last_seen_seq: 0, last_checked_at: null, channel_incarnation: null });
    expect(row.last_responded_at).toBeInstanceOf(Date);
  });

  it('a post sets last_responded_at only on an existing row: the check, the cursor, the incarnation and updated_at are as before', async () => {
    await stampChannelCheck(db, worker.id, team.id);
    await db.$executeRaw`UPDATE channel_read_states SET last_seen_seq = 7, channel_incarnation = 3, updated_at = ${at(-30)} WHERE worker_id = ${worker.id}`;
    const [before] = await rows();
    await postTeam(session.id);
    const [after] = await rows();
    expect(before.last_responded_at).toBeNull();
    expect(after.last_responded_at).toBeInstanceOf(Date);
    expect({ ...after, last_responded_at: null }).toEqual({ ...before, last_responded_at: null });
  });

  // #8729 (F4 of #8698): the two cases above reach the ON CONFLICT branch only against a row `stampChannelCheck` made. Here the row was
  // made by a post, so the second post meets a row `stampChannelResponse` itself inserted: one row, the stamp advanced.
  it('a second post advances last_responded_at on the row the first post made: one row, nothing else moves', async () => {
    await postTeam(session.id);
    const [first] = await rows();
    expect(first.last_responded_at).toBeInstanceOf(Date);
    // `now()` is one value per statement, so back-date the first stamp instead of sleeping. Written in SQL on the column's own clock
    // (`now() AT TIME ZONE 'UTC'`, as `stampChannelResponse` writes it): a Date parameter into this timestamp-without-tz column is
    // converted by the session's time zone, which made the train host (not UTC) read back an hour off (#8753, train 310).
    await db.$executeRaw`UPDATE channel_read_states SET last_responded_at = (now() AT TIME ZONE 'UTC') - interval '30 minutes' WHERE worker_id = ${worker.id}`;
    const [backdated] = await rows();
    expect((backdated.last_responded_at as Date).getTime()).toBeLessThan((first.last_responded_at as Date).getTime());
    await postTeam(session.id);
    const all = await rows();
    expect(all).toHaveLength(1);
    const [second] = all;
    expect((second.last_responded_at as Date).getTime()).toBeGreaterThan((backdated.last_responded_at as Date).getTime());
    expect((second.last_responded_at as Date).getTime()).toBeGreaterThanOrEqual((first.last_responded_at as Date).getTime());
    expect({ ...second, last_responded_at: null }).toEqual({ ...backdated, last_responded_at: null });
  });

  it('a person\'s post (asMe) and a read leave it NULL', async () => {
    await postTeam(null);
    expect(await rows()).toEqual([]);
    await stampChannelCheck(db, worker.id, team.id);
    const [row] = await rows();
    expect(row.last_checked_at).toBeInstanceOf(Date);
    expect(row.last_responded_at).toBeNull();
  });

  it('stampChannelResponse refuses a channel that is not the team channel and a retired worker, and writes no row', async () => {
    expect(await stampChannelResponse(db, worker.id, other.id)).toBe(false);
    expect(await rows()).toEqual([]);
    await db.worker.update({ where: { id: worker.id }, data: { retiredAt: new Date() } });
    expect(await stampChannelResponse(db, worker.id, team.id)).toBe(false);
    expect(await rows()).toEqual([]);
  });

  it('stampChannelResponse refuses the team channel of another App and writes no row', async () => {
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    const foreign = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:foreign`, name: 'foreign', class: 'app', appId: otherApp.id, sharedMemoryOfAgentId: agent.id } });
    const foreignTeam = (await ensureChannelWithRoot(db, { memoryId: foreign.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: otherApp.id })).channel;
    expect(await stampChannelResponse(db, worker.id, foreignTeam.id)).toBe(false);
    expect(await rows()).toEqual([]);
  });

  it('is written for a worker that has no ticker', async () => {
    expect(await db.ticker.count({ where: { appId: app.id } })).toBe(0);
    expect(await stampChannelResponse(db, worker.id, team.id)).toBe(true);
    expect((await rows())[0].last_responded_at).toBeInstanceOf(Date);
  });
});
