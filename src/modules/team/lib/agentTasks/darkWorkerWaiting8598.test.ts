/**
 * #8598 — the `overdue` trigger of the dark-worker alarm is exempt for a worker that is only waiting: every open task is
 * blocked or carries a waiting mark, and nothing delivered to it goes unanswered (R158, ruling 0185). Session activity
 * is not the signal.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { evaluateDarkWorkers } from './darkWorker.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const MIN = 60_000;
const NOW = new Date();
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MIN);

let appId: string;
let userId: string;
let workerId: string;
let channelId: string;
let memoryId: string;
let rootId: string;
let agentId: string;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'dw-org', urn: `dw-${suffix}.com` } });
  userId = (await db.user.create({ data: { id: generateId(), email: `${suffix}@waiting8598.test`, roles: ['READER'] } })).id;
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer`, visibility: 'ORGANIZATION' } });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } })).id;
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  await db.appMember.create({ data: { appId, userId, role: 'member' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId, sharedMemoryOfAgentId: agent.id },
  });
  memoryId = memory.id;
  agentId = agent.id;
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: userId, asDefaultOfAppId: appId });
  channelId = made.channel.id;
  rootId = made.rootId;
  workerId = (await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name: 'Liam', slug: 'liam', role: 'engineer', heldByUserId: userId, heldAt: new Date() },
  })).id;
  // Live, and quiet far longer than the App's window: activity exempts nothing here.
  await db.session.create({ data: { id: generateId(), appId, userId, workerId, agentId: agent.id, type: 'DEVELOPER', startedAt: at(120), updatedAt: at(90) } });
});

type TaskState = { blocked?: boolean; status?: string; waitingReason?: string; waitingUntil?: Date };
/** Assigned 60 minutes ago, past the settings timer (25 minutes), and never checked: OVERDUE. */
const task = (state: TaskState = {}) =>
  db.agentTask.create({ data: { appId, title: 'T', ownerUserId: userId, assigneeWorkerId: workerId, assignedAt: at(60), ...state,
    ...(state.status === 'started' || state.status === 'finished' ? { startedAt: at(60) } : {}),
    ...(state.status === 'finished' ? { finishedAt: at(50), resultOutcome: 'succeeded' } : {}) } });
const delivered = (minutesAgo: number) => db.workerWakeAck.create({ data: { workerId, wakeKey: generateId(), ackedAt: at(minutesAgo) } });
const checked = (minutesAgo: number) =>
  db.channelReadState.create({ data: { workerId, appId, channelId, lastSeenSeq: 0, lastCheckedAt: at(minutesAgo) } });
const reasons = async () =>
  (await db.agentTeamEvent.findMany({ where: { subjectWorkerId: workerId, type: 'alarm.dark-worker' } })).map((e) => (e.payload as { reason: string }).reason);
const pass = () => evaluateDarkWorkers(db, NOW);
/** A message mentioning the worker, posted at the real clock; the evaluator is then run at a LATER `now` so the wake's age is exact. */
const ping = async () => {
  await db.registerEntry.create({ data: { id: generateId(), appId, channelId, attendeeWorkerId: workerId, role: 'BOTH' } });
  const enc = await getMemoryEncryptionInfo(db, memoryId);
  await appendChatMessage(db, { id: rootId, memoryId, loc: 'chats:team' }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId, loc: `chats:team:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channelId, content: 'ping @liam', data: { mentions: ['liam'] } } }),
  { asChannel: true });
};
/** 31 minutes on from the real clock: past the App's 30 minute wake window, and the timer is still OVERDUE. */
const later = () => new Date(Date.now() + 31 * MIN);

describe('#8598 a worker that is only waiting is not dark by overdue', () => {
  it('all open tasks blocked, nothing delivered: no episode', async () => {
    await task({ blocked: true });
    await task({ blocked: true });
    expect(await pass()).toEqual([]);
    expect(await db.darkWorkerEpisode.count()).toBe(0);
  });

  it('a started task with a waiting mark in effect counts as waiting', async () => {
    await task({ status: 'started', waitingReason: 'two seats', waitingUntil: at(-60) });
    expect(await pass()).toEqual([]);
  });

  it('a started task that is not marked waiting is work in hand: alarmed, whatever else is blocked', async () => {
    await task({ blocked: true });
    await task({ status: 'started' });
    expect(await pass()).toHaveLength(1);
  });

  it('a waiting mark past its end does not', async () => {
    await task({ status: 'started', waitingReason: 'two seats', waitingUntil: at(1) });
    expect(await pass()).toHaveLength(1);
  });

  it('one unblocked open task: alarmed, reason overdue', async () => {
    await task({ blocked: true });
    await task();
    expect(await pass()).toHaveLength(1);
    expect(await reasons()).toEqual(['overdue']);
  });

  it('a finished unblocked task is not open', async () => {
    await task({ blocked: true });
    await task({ status: 'finished' });
    expect(await pass()).toEqual([]);
  });

  it('a delivered wake with no check after it: alarmed though every task is blocked', async () => {
    await task({ blocked: true });
    await delivered(10);
    expect(await pass()).toHaveLength(1);
    expect(await reasons()).toEqual(['overdue']);
  });

  it('a delivered wake inside the 5 minute slack is not yet unanswered', async () => {
    await task({ blocked: true });
    await delivered(4);
    expect(await pass()).toEqual([]);
  });

  it('a check after the delivery answers it', async () => {
    await task({ blocked: true });
    await delivered(50);
    await checked(40); // still past the timer, so OVERDUE
    expect(await pass()).toEqual([]);
  });

  it('a check before the delivery does not', async () => {
    await task({ blocked: true });
    await checked(40);
    await delivered(30);
    expect(await pass()).toHaveLength(1);
  });

  it('an unanswered ticker wake is alarmed though every task is blocked', async () => {
    await task({ blocked: true });
    const ticker = await db.ticker.create({ data: { id: generateId(), appId, name: 't', slug: 't', tickCode: 'tick.t', cadenceSeconds: 1800, ownerUserId: userId } });
    await db.tickerSubscription.create({ data: { id: generateId(), tickerId: ticker.id, workerId } });
    await db.workerDeliveryTick.create({ data: { workerId, tickerId: ticker.id, lastAckedTick: 1, ackedAt: at(10) } });
    await checked(2); // a check of the team channel; the ticker's own response is what counts
    expect(await pass()).toHaveLength(1);
    expect(await reasons()).toEqual(['overdue']);
  });

  it('an open episode ends once the worker is only waiting', async () => {
    const t = await task();
    expect(await pass()).toHaveLength(1);
    await db.agentTask.update({ where: { id: t.id }, data: { blocked: true } });
    expect(await pass()).toEqual([]);
    expect(await db.darkWorkerEpisode.count({ where: { endedAt: null } })).toBe(0);
  });

  it('a session that has ended stays exempt, as before', async () => {
    await task();
    await db.session.updateMany({ where: { workerId }, data: { endedAt: at(1) } });
    expect(await pass()).toEqual([]);
  });
});

describe('#8656 the exemption\'s remaining branches', () => {
  it('a worker with no open task is not waiting: its agent does not use tasks, so no task is no exemption; alarmed, reason overdue', async () => {
    await db.agent.update({ where: { id: agentId }, data: { usesTasks: false } });
    expect(await pass()).toHaveLength(1);
    expect(await reasons()).toEqual(['overdue']);
  });

  it('a waiting-only worker with a wake left unacknowledged past the window, quiet: alarmed, reason wake-unacked (not overdue)', async () => {
    await task({ blocked: true });
    await ping();
    expect(await evaluateDarkWorkers(db, later())).toHaveLength(1);
    expect(await reasons()).toEqual(['wake-unacked']);
  });

  it('the same worker driven inside the window: no alarm (the activity read runs for it, not skipped as overdue)', async () => {
    await task({ blocked: true });
    await ping();
    await db.session.updateMany({ where: { workerId }, data: { updatedAt: new Date(Date.now() + 29 * MIN) } });
    expect(await evaluateDarkWorkers(db, later())).toEqual([]);
    expect(await reasons()).toEqual([]);
  });
});
