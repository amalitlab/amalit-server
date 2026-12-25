/**
 * #6571 (cor:agt:080:15 r17, scenario S8) — the daily budget alarm's own wake is exempt from the spent budget, and carries
 * ONLY the alarm. Whatever else the worker is due stays withheld; the day's count is the same after the ack; the cadence
 * floor (cor:agt:080:13) still holds it. A manager's mention is exempt by its own rule, so it is delivered as before.
 *
 * `exempt` covers a whole wake, so the pin that matters is the non-manager row: a worker listed for the alarm who is ALSO due
 * a non-manager mention and a task must get the alarm alone. Marking the whole bundle exempt hands those past a spent budget.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from '../tickers/dueWakes.js';
import { raiseWakeBudgetAlarm } from './wakeLimitAlarms.js';
import { SATURATION_EVENT_TYPE } from '../../../proj/lib/agentTasks/saturation.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
vi.setConfig({ testTimeout: 30_000 });
const MIN = 60_000;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let manager: { id: string };
let holder: { id: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: { id: string };
let boss: { id: string };
let liam: { id: string };
let channelId: string;
let floorMs: number;
let mem: { memory: { id: string }; made: { channel: { id: string }; rootId: string } };
/** The origin, taken per test from the real clock: a proof is acknowledged against it. */
let T0: Date;
const at = (min: number) => new Date(T0.getTime() + min * MIN);

const mkUser = (n: number) =>
  db.user.create({
    data: { id: generateId(), githubId: 6_571_000 + n * 1000 + Math.floor(Math.random() * 1000), githubUsername: `wb-${n}-${generateId().slice(-8)}`, roles: ['READER'] },
    select: { id: true },
  });
const mkWorker = (name: string, extra: Record<string, unknown> = {}) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder.id, heldAt: new Date(), ...extra },
    select: { id: true },
  });

beforeEach(async () => {
  await cleanDb(db);
  T0 = new Date();
  const suffix = generateId().slice(-10).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'wb-org', urn: `wb-org-${suffix}.com` } });
  [manager, holder] = [await mkUser(1), await mkUser(2)];
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  boss = await mkWorker('Boss');
  liam = await mkWorker('Liam', { reportsToWorkerId: boss.id, role: 'Coordinator' });
  // The budget is spent from the first wake, and Liam's role is the one the alarm is listed to.
  await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 0 } });
  await db.agentTaskStallSchedule.upsert({ where: { appId: app.id }, create: { appId: app.id, saturationWakeRoles: ['coordinator'] }, update: { saturationWakeRoles: ['coordinator'] } });
  floorMs = (await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { tickerMinCadenceSeconds: true } })).tickerMinCadenceSeconds * 1000;
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id });
  channelId = made.channel.id;
  await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId, attendeeWorkerId: liam.id, role: 'BOTH' } });
  mem = { memory, made };
});

/** A message mentioning Liam, by a manager or not. */
async function mention(managerPost: boolean) {
  const enc = await getMemoryEncryptionInfo(db, mem.memory.id);
  await appendChatMessage(db, { id: mem.made.rootId, memoryId: mem.memory.id, loc: 'chats:team' }, enc, async ({ tx, seq, msgNum }) =>
    tx.node.create({ data: { id: generateId(), memoryId: mem.memory.id, loc: `chats:team:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channelId, content: 'synthetic @liam', data: { mentions: ['liam'], ...(managerPost ? { managerPost: true } : {}) } } }),
    { asChannel: true });
}
/** A task assigned to Liam long ago: a due wake of its own. */
async function dueTask(w: { id: string } = liam) {
  const old = new Date(Date.now() - 600 * MIN);
  const t = await db.agentTask.create({
    data: { appId: app.id, title: `Task ${generateId().slice(-4)}`, ownerWorkerId: boss.id, assigneeWorkerId: w.id, assignedAt: old, createdAt: old },
    select: { id: true, handle: true },
  });
  await db.agentTeamEvent.create({ data: { appId: app.id, type: 'task.assigned', taskId: t.id, subjectWorkerId: w.id, createdAt: old } });
  return t;
}
/** A saturation alarm that names Liam through its own chain, already woken. */
async function saturationAlarm() {
  const eventId = generateId();
  const created = at(-3);
  await db.agentTeamEvent.create({ data: { id: eventId, appId: app.id, type: SATURATION_EVENT_TYPE, severity: 'alarm', chain: [{ workerId: liam.id }], createdAt: created, payload: { family: 'claude', tier: 'mid', role: 'server-engineer' } } });
  await db.agentTeamAlarmSchedule.create({ data: { eventId, chainIndex: 0, dueAt: created, wokenAt: created } });
  await db.saturationEpisode.create({ data: { appId: app.id, family: 'claude', tier: 'mid', role: 'server-engineer', eventId, openedAt: created } });
}
const dueFor = (now: Date) => computeDueWakes({ ctx: ctx(manager.id), app, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, now });
const liamWake = (page: Awaited<ReturnType<typeof dueFor>>) => page.wakes.find((w) => w.workerId === liam.id);
const kinds = (w: NonNullable<ReturnType<typeof liamWake>>) => w.wake.reasons.map((r) => (r.kind === 'TASK' ? `TASK:${r.handle}` : r.kind)).sort();
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
/** The wakes charged on the day an acknowledgement made now is charged to; no row is no charge. */
const dayCount = async () => (await db.appWakeDay.findUnique({ where: { appId_day: { appId: app.id, day: utcDay(new Date()) } } }))?.wakes ?? 0;
/** The alarm is raised a minute before the origin, but never on the day before it: its day and its time stay on one UTC day. */
const raise = () => raiseWakeBudgetAlarm(db, app.id, utcDay(T0), 3, new Date(Math.max(at(-1).getTime(), utcDay(T0).getTime())));

describe('the budget alarm wake under a spent budget (cor:agt:080:15 r17, S8)', () => {
  it('a listed worker due a non-manager mention and a task gets the alarm ALONE; the day count is unchanged; the rest stays due', async () => {
    await mention(false);
    await dueTask();
    // Before the alarm: the budget is spent, so nothing is delivered.
    expect(liamWake(await dueFor(at(-2)))).toBeUndefined();
    expect(await raise()).not.toBeNull();
    const page = await dueFor(at(0));
    const wake = liamWake(page)!;
    expect(wake, 'the alarm gets through the spent budget').toBeDefined();
    expect(kinds(wake), 'and carries only the alarm').toEqual(['TASK:WAKEBUDGET']);
    expect(wake.wake.channels).toEqual([]);
    expect(page.status, 'the rest of the bundle is reported as withheld').toBe('WAKE_BUDGET_EXHAUSTED');
    expect(page.withheld).toBe(1);
    await M.acknowledgeWakes({}, { proofs: [wake.proof] }, ctx(manager.id));
    expect(await dayCount(), 'the ack charges nothing').toBe(0);
    // The mention and the task were never delivered: still due, still withheld by the spent budget.
    const later = await dueFor(at(floorMs / MIN + 5));
    expect(liamWake(later)).toBeUndefined();
    expect(later.status).toBe('WAKE_BUDGET_EXHAUSTED');
    expect(later.withheld).toBe(1);
    expect(await dayCount()).toBe(0);
  });

  it('a manager\'s mention is delivered as before, by its own exemption: with the alarm, and still no charge', async () => {
    await mention(true);
    const task = await dueTask();
    expect(await raise()).not.toBeNull();
    const wake = liamWake(await dueFor(at(0)))!;
    expect(kinds(wake)).toEqual(['MENTION', `TASK:${task.handle}`, 'TASK:WAKEBUDGET']);
    await M.acknowledgeWakes({}, { proofs: [wake.proof] }, ctx(manager.id));
    expect(await dayCount()).toBe(0);
  });

  it('the cadence floor still holds the alarm\'s wake', async () => {
    expect(await raise()).not.toBeNull();
    await db.workerWakeAck.create({ data: { workerId: liam.id, wakeKey: 'k', ackedAt: at(-1) } });
    const held = await dueFor(at(0));
    expect(liamWake(held), 'a minute after the last wake: inside the floor').toBeUndefined();
    expect(liamWake(await dueFor(at(floorMs / MIN + 1)))).toBeDefined();
  });

  it('control for the next row: with the budget not spent, the same saturation alarm reaches Liam', async () => {
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 100 } });
    await saturationAlarm();
    const wake = liamWake(await dueFor(at(0)));
    expect(wake).toBeDefined();
    expect(kinds(wake!)).toEqual(['TASK:SATURATION']);
  });

  it('only the BUDGET alarm is exempt: another alarm for the same listed worker is withheld by the spent budget (the handle filter)', async () => {
    await saturationAlarm();
    const page = await dueFor(at(0));
    expect(liamWake(page), 'a saturation alarm does not pass a spent budget').toBeUndefined();
    expect(page.status).toBe('WAKE_BUDGET_EXHAUSTED');
    // With the budget alarm raised too, the wake carries the budget alarm alone, never the saturation one.
    expect(await raise()).not.toBeNull();
    const wake = liamWake(await dueFor(at(0)));
    expect(wake).toBeDefined();
    expect(kinds(wake!)).toEqual(['TASK:WAKEBUDGET']);
  });

  it('a worker the alarm does not list gets nothing through the spent budget', async () => {
    const rook = await mkWorker('Rook', { reportsToWorkerId: boss.id, role: 'Engineer' });
    await dueTask(rook);
    expect(await raise()).not.toBeNull();
    const page = await dueFor(at(0));
    expect(page.wakes.some((w) => w.workerId === rook.id)).toBe(false);
    const wake = liamWake(page);
    expect(wake, 'the same page does deliver the alarm to the listed worker').toBeDefined();
    expect(kinds(wake!)).toEqual(['TASK:WAKEBUDGET']);
  });
});
