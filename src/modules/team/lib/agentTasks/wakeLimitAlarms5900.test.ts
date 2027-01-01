/**
 * #5900 — hitting the wake-rate ceiling (cor:agt:080:13) or the daily wake budget (cor:agt:080:15) raises an alarm.
 * Rulings QBO (a sustained run, not one batched wait), QBP (post-limit route for the ceiling, saturation route for the
 * budget) and QBQ (once per episode / once per UTC day; ordinary alarms, open until acknowledged).
 *
 * Time is driven through `computeDueWakes`' `now`: a task assigned to a worker is its due wake, and a wake acknowledgement
 * a minute before `now` is the floor's clock, so the cadence floor holds it.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { computeDueWakes } from '../tickers/dueWakes.js';
import { recordCeilingHolds, raiseWakeBudgetAlarm, logWakeAlarmFailure, runAlarmInBackground } from './wakeLimitAlarms.js';
import { drainNodeUsage } from '../../../../shared/lib/pendingUsageWrites.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../platform/lib/chatRoot.js';
import { getMemoryEncryptionInfo } from '../../../core/lib/nodeCrypto.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
vi.setConfig({ testTimeout: 30_000 });
// The resolver-level stalled-write pin swaps this one write for a deferred promise; every other test runs the real function.
vi.mock('./wakeLimitAlarms.js', async (orig) => {
  const real = await orig<typeof import('./wakeLimitAlarms.js')>();
  return { ...real, recordCeilingHolds: vi.fn(real.recordCeilingHolds) };
});
const MIN = 60_000;
const CEILING = 'alarm.wake-ceiling';
const BUDGET = 'alarm.wake-budget';
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let manager: { id: string };
let holder: { id: string };
let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: { id: string };
let boss: { id: string; name: string | null };
let liam: { id: string; name: string | null };
let rook: { id: string; name: string | null };
let floorMs: number;
let ceilingMs: number;
/** A fixed origin comfortably in the future of every fixture row. */
const T0 = new Date(Date.now() + 2 * 3600_000);
const at = (min: number) => new Date(T0.getTime() + min * MIN);

const mkUser = (n: number) =>
  db.user.create({
    data: { id: generateId(), githubId: 5_900_000 + n * 1000 + Math.floor(Math.random() * 1000), githubUsername: `wl-${n}-${generateId().slice(-8)}`, roles: ['READER'] },
    select: { id: true },
  });
const mkWorker = (name: string, extra: Record<string, unknown> = {}) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder.id, heldAt: new Date(), ...extra },
    select: { id: true, name: true },
  });

beforeEach(async () => {
  heldAt.clear();
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'wl-org', urn: `wl-org-${suffix}.com` } });
  [manager, holder] = [await mkUser(1), await mkUser(2)];
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  boss = await mkWorker('Boss');
  liam = await mkWorker('Liam', { reportsToWorkerId: boss.id });
  rook = await mkWorker('Rook', { reportsToWorkerId: boss.id });
  // The shortest allowed duration keeps the stepped passes few; the default is pinned in 'the setting'.
  await db.app.update({ where: { id: app.id }, data: { wakeCeilingAlarmSeconds: 600 } });
  const a = await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { tickerMinCadenceSeconds: true, wakeCeilingAlarmSeconds: true } });
  floorMs = a.tickerMinCadenceSeconds * 1000;
  ceilingMs = a.wakeCeilingAlarmSeconds * 1000;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_wake_alarm_5900 ON agent_team_events');
  // The function too: left in the worker's database, it fails guardSearchPath5096 for every later file (AT0.15493).
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS refuse_wake_alarm_5900()');
});
/** Make every write of a wake-limit alarm event fail, as a database fault would; `lift` restores it. */
const refuseWakeAlarms = async () => {
  await db.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION refuse_wake_alarm_5900() RETURNS trigger AS $$ BEGIN
      IF NEW.type IN ('alarm.wake-ceiling', 'alarm.wake-budget') THEN RAISE EXCEPTION 'refused for the test'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_wake_alarm_5900 ON agent_team_events');
  await db.$executeRawUnsafe('CREATE TRIGGER refuse_wake_alarm_5900 BEFORE INSERT ON agent_team_events FOR EACH ROW EXECUTE FUNCTION refuse_wake_alarm_5900()');
};
const liftRefusal = () => db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_wake_alarm_5900 ON agent_team_events');

/** A due wake for `w`: a task assigned to it long ago. */
async function dueTask(w: { id: string }) {
  const old = new Date(Date.now() - 600 * MIN);
  const t = await db.agentTask.create({
    data: { appId: app.id, title: `Task ${generateId().slice(-4)}`, ownerWorkerId: boss.id, assigneeWorkerId: w.id, assignedAt: old, createdAt: old },
    select: { id: true },
  });
  // The wake is the task's latest assignment event, to its current assignee.
  await db.agentTeamEvent.create({ data: { appId: app.id, type: 'task.assigned', taskId: t.id, subjectWorkerId: w.id, createdAt: old } });
  return t;
}
/** The floor's clock: the worker's last acknowledged wake, a minute before `now`. */
const floorClock = (w: { id: string }, now: Date) =>
  db.workerWakeAck.upsert({
    where: { workerId_wakeKey: { workerId: w.id, wakeKey: 'k' } },
    create: { workerId: w.id, wakeKey: 'k', ackedAt: new Date(now.getTime() - MIN) },
    update: { ackedAt: new Date(now.getTime() - MIN) },
  });
/** The admitted read: the compute, then (as `resolvers.wake` does once the answer is admitted) the best-effort episode write. */
const dueFor = async (now: Date, extra: Record<string, unknown> = {}) => {
  const page = await computeDueWakes({ ctx: ctx(manager.id), app, reader: { manager: true, userId: manager.id }, requester: { userId: manager.id }, now, ...extra });
  if (page.ceilingHolds) {
    try { await recordCeilingHolds(db, page.ceilingHolds.appId, page.ceilingHolds.workerIds, page.ceilingHolds.now, page.ceilingHolds.floorMs); }
    catch (err) { logWakeAlarmFailure('ceiling', page.ceilingHolds.appId, err); }
  }
  return page;
};
const heldAt = new Map<string, number>();
/**
 * `w`'s wake held by the floor at `min` minutes after T0. Passes run every half floor window from the previous one, as a
 * poller's would, so a run is continuous; a `min` more than a floor window past the previous pass is a deliberate gap.
 */
async function hold(w: { id: string }, min: number, { gap = false }: { gap?: boolean } = {}) {
  const step = floorMs / MIN / 2;
  let from = heldAt.get(w.id);
  if (from === undefined || gap) from = min;
  else for (let m = from + step; m < min; m += step) await holdOnce(w, m);
  await holdOnce(w, min);
  heldAt.set(w.id, min);
}
async function holdOnce(w: { id: string }, min: number) {
  await floorClock(w, at(min));
  const page = await dueFor(at(min));
  expect(page.wakes.some((x) => x.workerId === w.id), 'the floor holds the wake').toBe(false);
}
/** The alarm writes run off the wake path now, so a test waits for the effect it expects. */
const eventually = async (check: () => Promise<boolean> | boolean) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
};
const alarms = (type: string) => db.agentTeamEvent.findMany({ where: { appId: app.id, type }, orderBy: { createdAt: 'asc' } });
const episodes = () => db.wakeCeilingEpisode.findMany({ where: { appId: app.id }, orderBy: { heldSince: 'asc' } });

describe('ceiling alarm: a sustained run, once per episode (QBO, QBQ)', () => {
  it('raises nothing below the sustained duration, one alarm at exactly the duration, and still one on later skips', async () => {
    await dueTask(liam);
    await hold(liam, 0);
    await hold(liam, ceilingMs / MIN / 2);
    await hold(liam, ceilingMs / MIN - 1);
    expect(await alarms(CEILING), 'a minute short of the duration').toHaveLength(0);
    await hold(liam, ceilingMs / MIN);
    const [alarm, ...rest] = await alarms(CEILING);
    expect(rest).toHaveLength(0);
    expect(alarm).toMatchObject({ severity: 'alarm', taskId: null, subjectWorkerId: liam.id, acknowledgedAt: null });
    await hold(liam, ceilingMs / MIN + 5);
    await hold(liam, ceilingMs / MIN + 10);
    expect(await alarms(CEILING), 'repeated skips in the same episode').toHaveLength(1);
    const [ep] = await episodes();
    expect(ep).toMatchObject({ workerId: liam.id, eventId: alarm!.id, endedAt: null });
  });

  it('a single batched wait never alarms: a held window followed by a delivery ends the episode before the duration', async () => {
    await dueTask(liam);
    await hold(liam, 0);
    await hold(liam, 1);
    // Nothing is held for more than a floor-length window (the wake was delivered), then another short wait.
    await hold(liam, 1 + floorMs / MIN + 3, { gap: true });
    expect(await alarms(CEILING)).toHaveLength(0);
    const eps = await episodes();
    expect(eps).toHaveLength(2);
    expect(eps[0]!.endedAt).not.toBeNull();
  });

  it('an episode that ends and restarts raises a second alarm after another full duration', async () => {
    await dueTask(liam);
    await hold(liam, 0);
    await hold(liam, ceilingMs / MIN);
    expect(await alarms(CEILING)).toHaveLength(1);
    // A gap of more than one floor window with no skip ends the episode.
    const restart = ceilingMs / MIN + floorMs / MIN + 5;
    await hold(liam, restart, { gap: true });
    await hold(liam, restart + ceilingMs / MIN);
    expect(await alarms(CEILING)).toHaveLength(2);
    expect((await episodes()).map((e) => e.endedAt !== null)).toEqual([true, false]);
  });

  it('two workers held for the duration raise two alarms, one each', async () => {
    await dueTask(liam);
    await dueTask(rook);
    const step = floorMs / MIN / 2;
    for (let m = 0; m <= ceilingMs / MIN; m += step) {
      for (const w of [liam, rook]) await floorClock(w, at(m));
      await dueFor(at(m));
    }
    expect((await alarms(CEILING)).map((a) => a.subjectWorkerId).sort()).toEqual([liam.id, rook.id].sort());
  });

  it('concurrent hits raise one alarm', async () => {
    await db.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(0), lastHeldAt: at(ceilingMs / MIN - 1) } });
    await Promise.all([1, 2, 3, 4].map(() => recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN), floorMs)));
    expect(await alarms(CEILING)).toHaveLength(1);
    expect((await episodes()).filter((e) => e.alarmedAt !== null)).toHaveLength(1);
  });

  it('a preview raises nothing and writes no episode state', async () => {
    await dueTask(liam);
    await floorClock(liam, at(0));
    await dueFor(at(0), { preview: true });
    await floorClock(liam, at(ceilingMs / MIN));
    await dueFor(at(ceilingMs / MIN), { preview: true });
    expect(await episodes()).toHaveLength(0);
    expect(await alarms(CEILING)).toHaveLength(0);
  });

  it('only a worker of this App is recorded (App B never touches App A)', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    await recordCeilingHolds(db, other.id, [liam.id], at(0), floorMs);
    expect(await episodes()).toHaveLength(0);
    expect(await db.wakeCeilingEpisode.count({ where: { appId: other.id } })).toBe(0);
  });
});

describe('ceiling alarm: review fixes (#6526 BLIND/SEC)', () => {
  it('a late pass (its time older than the episode) never moves the episode back, so it cannot raise a false alarm', async () => {
    // Pass B (minute 15) opened the episode; pass A (minute 0) was delayed and arrives afterwards.
    await recordCeilingHolds(db, app.id, [liam.id], at(15), floorMs);
    await recordCeilingHolds(db, app.id, [liam.id], at(0), floorMs);
    const [ep] = await episodes();
    expect(ep!.heldSince.getTime()).toBe(at(15).getTime());
    expect(ep!.lastHeldAt.getTime()).toBe(at(15).getTime());
    expect(await alarms(CEILING)).toHaveLength(0);
  });

  it('the polls of one ordinary wait never alarm, even when the floor is longer than the sustained duration', async () => {
    await db.app.update({ where: { id: app.id }, data: { deliveryStuckWindowSeconds: 7200, tickerMinCadenceSeconds: 1800, tickerSelfSubscribeCadenceSeconds: 1800 } });
    const longFloor = 1800 * 1000;
    // Skips across one whole floor window (30 min) with a 10 min threshold: one wait, no sustained run.
    for (const m of [0, 10, 20, 29]) await recordCeilingHolds(db, app.id, [liam.id], at(m), longFloor);
    expect(await alarms(CEILING)).toHaveLength(0);
    // Holds that continue into the next window are sustained.
    await recordCeilingHolds(db, app.id, [liam.id], at(40), longFloor);
    expect(await alarms(CEILING)).toHaveLength(1);
  });

  it('a poll slower than half the floor still reaches the alarm (a delivery between two skips does not end the episode)', async () => {
    // Floor 2 min, polls 3 min apart: the gap across a delivery exceeds one floor window but not two.
    for (const m of [0, 3, 6, 9, 12]) await recordCeilingHolds(db, app.id, [liam.id], at(m), floorMs);
    expect(await alarms(CEILING)).toHaveLength(1);
    expect(await episodes()).toHaveLength(1);
  });

  it('the raise runs at SERIALIZABLE (a raise racing an account merge is a cycle Postgres aborts), the hold does not', async () => {
    await db.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(0), lastHeldAt: at(ceilingMs / MIN - 1) } });
    const spy = vi.spyOn(db, '$transaction');
    await recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN), floorMs);
    const levels = spy.mock.calls.map((c) => (c[1] as { isolationLevel?: string } | undefined)?.isolationLevel ?? null);
    // One short sweep transaction per live worker, then the hold, then the raise: only the raise is SERIALIZABLE.
    expect(levels.slice(0, -1).every((l) => l === null)).toBe(true);
    expect(levels.at(-1)).toBe('Serializable');
    expect(levels.filter((l) => l === 'Serializable')).toHaveLength(1);
    expect(await alarms(CEILING)).toHaveLength(1);
  });

  it('a stale pass cannot raise or backdate an alarm for an episode a newer pass already holds', async () => {
    await db.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(0), lastHeldAt: at(ceilingMs / MIN + 3) } });
    await recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN), floorMs); // older than lastHeldAt
    expect(await alarms(CEILING)).toHaveLength(0);
    await recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN + 3), floorMs);
    const [a] = await alarms(CEILING);
    expect(a!.createdAt.getTime()).toBe(at(ceilingMs / MIN + 3).getTime());
  });

  it('two passes with far-apart clocks never stitch one episode out of two runs (20 concurrent pairs)', async () => {
    const workers = await Promise.all(Array.from({ length: 20 }, (_, i) => mkWorker(`Pair${i}`, { reportsToWorkerId: boss.id })));
    await Promise.all(workers.flatMap((w) => [recordCeilingHolds(db, app.id, [w.id], at(0), floorMs), recordCeilingHolds(db, app.id, [w.id], at(30), floorMs)]));
    expect(await alarms(CEILING)).toHaveLength(0);
    for (const e of await episodes()) expect(e.lastHeldAt.getTime() - e.heldSince.getTime()).toBeLessThan(ceilingMs);
  });

  it('a delayed pass after a newer episode closed records nothing: no resurrection, no backdated alarm (Jane)', async () => {
    await db.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(20), lastHeldAt: at(40), endedAt: at(45) } });
    for (const m of [0, 2, 4, 6, 8, 10, 12]) await recordCeilingHolds(db, app.id, [liam.id], at(m), floorMs);
    expect(await episodes()).toHaveLength(1);
    expect(await alarms(CEILING)).toHaveLength(0);
    // Between the closed episode's last skip (40) and its end (45) is just as late.
    await recordCeilingHolds(db, app.id, [liam.id], at(42), floorMs);
    expect(await episodes()).toHaveLength(1);
    // A pass newer than the closed episode still starts a fresh one.
    await recordCeilingHolds(db, app.id, [liam.id], at(60), floorMs);
    expect(await episodes()).toHaveLength(2);
  });

  it('an empty-worker pass that closes an episode is the ordering watermark: delayed holds never backdate an alarm or its escalation (Beckett)', async () => {
    await recordCeilingHolds(db, app.id, [liam.id], at(0), floorMs);
    await recordCeilingHolds(db, app.id, [], at(30), floorMs); // the housekeeping pass with no held workers closes the episode at 30
    const [closed] = await episodes();
    expect(closed.endedAt?.getTime()).toBe(at(30).getTime());
    for (const m of [5, 7, 9, 11, 13, 15]) await recordCeilingHolds(db, app.id, [liam.id], at(m), floorMs);
    expect(await episodes()).toHaveLength(1);
    expect(await alarms(CEILING)).toHaveLength(0);
    // A genuinely later observation still starts a fresh episode.
    await recordCeilingHolds(db, app.id, [liam.id], at(31), floorMs);
    expect(await episodes()).toHaveLength(2);
  });

  it('a sweep waits for a hold in flight and then closes its episode: delayed holds never backdate the alarm (Beckett P2, barrier)', async () => {
    await recordCeilingHolds(db, app.id, [liam.id], at(0), floorMs);
    let release!: () => void;
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const gate = new Promise<void>((r) => { release = r; });
    // A hold in flight: holds the worker's advisory lock, then extends the episode to minute 2 as holdOne would.
    const inflight = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wake-ceiling:' + liam.id}))`;
      locked();
      await gate;
      await tx.wakeCeilingEpisode.updateMany({ where: { workerId: liam.id, endedAt: null }, data: { lastHeldAt: at(2) } });
    }, { timeout: 30_000 });
    await lockTaken;
    let swept = false;
    const sweep = recordCeilingHolds(db, app.id, [], at(30), floorMs).then(() => { swept = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(swept).toBe(false); // waiting, not skipping
    release();
    await inflight;
    await sweep;
    const [closed] = await episodes();
    expect(closed.endedAt?.getTime()).toBe(at(30).getTime());
    for (const m of [5, 7, 9, 11]) await recordCeilingHolds(db, app.id, [liam.id], at(m), floorMs);
    expect(await episodes()).toHaveLength(1);
    expect(await alarms(CEILING)).toHaveLength(0);
  });

  it('a sweep also waits for a FIRST hold in flight (no episode committed yet): delayed holds never backdate the alarm (Beckett/Dara P2, barrier)', async () => {
    let release!: () => void;
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const gate = new Promise<void>((r) => { release = r; });
    // A first hold in flight: holds the lock BEFORE its episode insert commits.
    const inflight = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wake-ceiling:' + liam.id}))`;
      locked();
      await gate;
      await tx.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(0), lastHeldAt: at(0) } });
    }, { timeout: 30_000 });
    await lockTaken;
    let swept = false;
    const sweep = recordCeilingHolds(db, app.id, [], at(30), floorMs).then(() => { swept = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(swept).toBe(false);
    release();
    await inflight;
    await sweep;
    const [closed] = await episodes();
    expect(closed.endedAt?.getTime()).toBe(at(30).getTime());
    for (const m of [5, 7, 9, 11]) await recordCeilingHolds(db, app.id, [liam.id], at(m), floorMs);
    expect(await episodes()).toHaveLength(1);
    expect(await alarms(CEILING)).toHaveLength(0);
  });

  it("a hold ends its own worker's stale episode at its own time when the sweep fails (Arden/Caspian pin)", async () => {
    await db.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(0), lastHeldAt: at(1) } });
    // The sweep's worker listing is refused, so only holdOne's own closer can end the stale episode.
    const failing = new Proxy(db, {
      get: (target, prop, recv) =>
        prop === '$queryRaw' ? () => Promise.reject(new Error('sweep refused')) : Reflect.get(target, prop, recv),
    }) as typeof db;
    await expect(recordCeilingHolds(failing, app.id, [liam.id], at(30), floorMs)).rejects.toThrow('sweep refused');
    const eps = (await episodes()).sort((p, q) => p.heldSince.getTime() - q.heldSince.getTime());
    expect(eps).toHaveLength(2);
    expect(eps[0].endedAt?.getTime()).toBe(at(30).getTime());
  });

  it('a failed alarm write keeps the hold, so the next pass still sees one continuous run and raises', async () => {
    await db.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(0), lastHeldAt: at(ceilingMs / MIN - 1) } });
    await refuseWakeAlarms();
    await expect(recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN), floorMs)).rejects.toThrow();
    await liftRefusal();
    const [ep] = await episodes();
    expect(ep!.lastHeldAt.getTime(), 'the observation survived the failed raise').toBe(at(ceilingMs / MIN).getTime());
    // The next pass is within one floor window of the persisted observation, so the same episode raises.
    await recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN + floorMs / MIN - 0.5), floorMs);
    expect(await alarms(CEILING)).toHaveLength(1);
    expect(await episodes()).toHaveLength(1);
  });
});

describe('ceiling alarm: wake kinds, quiet episodes, off the wake path (#6526 LOCAL)', () => {
  it('a manager-mention wake held by the floor counts toward an episode', async () => {
    const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
    const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id });
    await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: made.channel.id, attendeeWorkerId: liam.id, role: 'BOTH' } });
    const enc = await getMemoryEncryptionInfo(db, memory.id);
    await appendChatMessage(db, { id: made.rootId, memoryId: memory.id, loc: 'chats:team' }, enc, async ({ tx, seq, msgNum }) =>
      tx.node.create({ data: { id: generateId(), memoryId: memory.id, loc: `chats:team:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: made.channel.id, content: 'synthetic @liam', data: { mentions: ['liam'] } } }),
      { asChannel: true });
    await floorClock(liam, at(0));
    const page = await dueFor(at(0));
    expect(page.wakes.some((x) => x.workerId === liam.id), 'held by the floor').toBe(false);
    expect((await episodes()).map((e) => e.workerId)).toEqual([liam.id]);
  });

  it('a stop wake is delivered through the floor and never counts toward an episode', async () => {
    // A due task and a floor clock inside the window: the stop wake REACHES the floor branch, which a hold would record.
    await dueTask(liam);
    await floorClock(liam, at(0));
    await db.agentTeamEvent.create({ data: { appId: app.id, type: 'stop.notice', subjectWorkerId: liam.id, payload: { signalId: generateId(), level: 'stop', notice: 'stop', interrupt: false } } });
    const page = await dueFor(at(0), { acceptsStop: true });
    expect(page.wakes.some((x) => x.workerId === liam.id), 'the stop skips the floor').toBe(true);
    expect(await episodes()).toHaveLength(0);
  });

  it('a pass that holds nobody still closes an episode whose floor window passed quietly', async () => {
    await recordCeilingHolds(db, app.id, [liam.id], at(0), floorMs);
    expect((await episodes())[0]!.endedAt).toBeNull();
    const page = await dueFor(at(floorMs / MIN + 5)); // nothing is due, nobody is held
    expect(page.ceilingHolds?.workerIds).toEqual([]);
    expect((await episodes())[0]!.endedAt).not.toBeNull();
  });

  it('the wake resolver answers while a ceiling write is stalled, and an alarm write is not awaited', async () => {
    await dueTask(liam);
    await floorClock(liam, at(0));
    let release!: () => void;
    let entered!: () => void;
    const enteredWrite = new Promise<void>((r) => { entered = r; });
    const stalled = new Promise<string[]>((r) => { release = () => r([]); });
    vi.mocked(recordCeilingHolds).mockClear();
    vi.mocked(recordCeilingHolds).mockImplementationOnce(() => { entered(); return stalled; });
    try {
      const read = await Promise.race([
        Q.dueWakes({}, { appRef: `${org.urn}:team` }, ctx(manager.id)),
        new Promise((r) => setTimeout(() => r('STILL_WAITING'), 3000)),
      ]);
      expect(read, 'the decided wake response did not wait for the alarm write').not.toBe('STILL_WAITING');
      // THIS read entered the write (not an earlier test's call), and it is still stalled.
      await expect(Promise.race([enteredWrite.then(() => 'entered'), new Promise((r) => setTimeout(() => r('never'), 2000))])).resolves.toBe('entered');
      expect(vi.mocked(recordCeilingHolds)).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it('an alarm write runs off the wake path: a stalled write does not delay the caller, a rejection is logged and swallowed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let release!: () => void;
    const stalled = new Promise<void>((r) => { release = r; });
    const t0 = Date.now();
    try {
      runAlarmInBackground(db, 'ceiling', app.id, () => stalled);
      expect(Date.now() - t0).toBeLessThan(50);
      runAlarmInBackground(db, 'budget', app.id, async () => { throw new Error('boom with SQL'); });
      // #7223: the work is registered with the client's usage-write tracker, so a boundary can wait for it: not while it stalls,
      // and once it is released (the registered promise is the catch-and-log wrapper, so the rejection is logged first).
      await expect(drainNodeUsage(db, { timeoutMs: 50 })).rejects.toThrow(/Timed out draining/);
    } finally {
      release(); // #7238: a failed expect above must not leave a never-settling promise registered on the shared db
    }
    await drainNodeUsage(db);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain('wake_budget_alarm.failed');
    expect(String(log.mock.calls[0]![0])).not.toContain('SQL');
  });
});

describe('ceiling alarm: recipients, acknowledgement, failure', () => {
  const raise = async () => {
    await db.wakeCeilingEpisode.create({ data: { appId: app.id, workerId: liam.id, heldSince: at(0), lastHeldAt: at(ceilingMs / MIN - 1) } });
    await recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN), floorMs);
    return (await alarms(CEILING))[0]!;
  };

  it('follows the reporting line, nearest first, escalating one member per window', async () => {
    const top = await mkWorker('Top');
    await db.worker.update({ where: { id: boss.id }, data: { reportsToWorkerId: top.id } });
    const alarm = await raise();
    expect(alarm.chain).toEqual([{ workerId: boss.id }, { workerId: top.id }]);
    const app2 = await db.app.findUniqueOrThrow({ where: { id: app.id }, select: { deliveryDarkAlarmWindowSeconds: true } });
    const sched = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: alarm.id }, orderBy: { chainIndex: 'asc' } });
    expect(sched.map((r) => r.chainIndex)).toEqual([0, 1]);
    expect(sched.map((r) => r.wokenAt !== null)).toEqual([true, false]);
    expect(sched[1]!.dueAt.getTime() - sched[0]!.dueAt.getTime()).toBe(app2.deliveryDarkAlarmWindowSeconds * 1000);
    // Acknowledging cancels the escalation: the later member is never woken.
    await M.acknowledgeAlarm({}, { eventId: alarm.id }, ctx(manager.id));
    const after = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: alarm.id }, orderBy: { chainIndex: 'asc' } });
    expect(after[1]!.wokenAt).toBeNull();
  });

  it('falls back to the App managers when the line is empty', async () => {
    await db.worker.update({ where: { id: liam.id }, data: { reportsToWorkerId: null } });
    const alarm = await raise();
    expect(alarm.chain).toEqual([{ userId: manager.id, via: 'manager' }]);
  });

  it('is acknowledged once by a manager; a second acknowledgement is refused', async () => {
    const alarm = await raise();
    const done = await M.acknowledgeAlarm({}, { eventId: alarm.id }, ctx(manager.id));
    expect(done.acknowledgedAt).not.toBeNull();
    await expect(M.acknowledgeAlarm({}, { eventId: alarm.id }, ctx(manager.id))).rejects.toMatchObject({ extensions: { code: 'ALARM_ALREADY_ACKNOWLEDGED' } });
    // Acknowledging does not end the episode, so a later skip raises nothing new.
    await recordCeilingHolds(db, app.id, [liam.id], at(ceilingMs / MIN + 1), floorMs);
    expect(await alarms(CEILING)).toHaveLength(1);
  });

  it('a failed alarm write never changes the wake and is retried on the next pass', async () => {
    await dueTask(liam);
    await hold(liam, 0);
    await floorClock(liam, at(1));
    const before = await dueFor(at(1));
    // The run has now been held long enough; the next pass must raise the alarm, and the database refuses the write.
    await db.wakeCeilingEpisode.updateMany({ where: { workerId: liam.id }, data: { heldSince: at(-ceilingMs / MIN) } });
    await refuseWakeAlarms();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await floorClock(liam, at(2));
    const during = await dueFor(at(2));
    expect(during.wakes.map((w) => w.workerId)).toEqual(before.wakes.map((w) => w.workerId));
    expect(during.status).toBe(before.status);
    expect(err.mock.calls.some((c) => String(c[0]).includes('wake_ceiling_alarm.failed'))).toBe(true);
    expect(await alarms(CEILING), 'nothing raised').toHaveLength(0);
    expect((await episodes())[0]!.alarmedAt, 'nothing claimed').toBeNull();
    await liftRefusal();
    await hold(liam, 3);
    expect(await alarms(CEILING), 'the next pass raises it').toHaveLength(1);
  });
});

describe('budget alarm: once per UTC day, with the day (QBQ), to the listed roles (QBP)', () => {
  const day = new Date(Date.UTC(2026, 11, 6));
  const stall = (roles: string[]) => db.agentTaskStallSchedule.upsert({ where: { appId: app.id }, create: { appId: app.id, saturationWakeRoles: roles }, update: { saturationWakeRoles: roles } });

  it('raises one alarm for the day however many times the budget is reported spent; the next day raises another', async () => {
    const first = await raiseWakeBudgetAlarm(db, app.id, day, 3, new Date());
    expect(first).not.toBeNull();
    expect(await raiseWakeBudgetAlarm(db, app.id, day, 5, new Date())).toBeNull();
    expect(await raiseWakeBudgetAlarm(db, app.id, day, 9, new Date())).toBeNull();
    expect(await alarms(BUDGET)).toHaveLength(1);
    expect(await raiseWakeBudgetAlarm(db, app.id, new Date(Date.UTC(2026, 11, 7)), 2, new Date())).not.toBeNull();
    expect(await alarms(BUDGET)).toHaveLength(2);
  });

  it('concurrent reports of the spent budget raise one alarm', async () => {
    const ids = await Promise.all([1, 2, 3, 4].map(() => raiseWakeBudgetAlarm(db, app.id, day, 1, new Date())));
    expect(ids.filter((i) => i !== null)).toHaveLength(1);
    expect(await alarms(BUDGET)).toHaveLength(1);
  });

  it('wakes the workers of the listed roles at once, names nobody else, and carries numbers only', async () => {
    await db.worker.update({ where: { id: liam.id }, data: { role: 'Engineer' } });
    await db.worker.update({ where: { id: rook.id }, data: { role: 'Coordinator' } });
    await stall(['coordinator']);
    const id = (await raiseWakeBudgetAlarm(db, app.id, day, 4, new Date()))!;
    const alarm = await db.agentTeamEvent.findUniqueOrThrow({ where: { id } });
    expect(alarm).toMatchObject({ severity: 'alarm', taskId: null, subjectWorkerId: null, chain: [{ workerId: rook.id }], payload: { day: '2026-12-06', withheld: 4 } });
    const sched = await db.agentTeamAlarmSchedule.findMany({ where: { eventId: id } });
    expect(sched.map((s) => s.wokenAt !== null)).toEqual([true]);
  });

  it('with no listed role the alarm is still written and readable, and wakes nobody', async () => {
    await stall([]);
    const id = (await raiseWakeBudgetAlarm(db, app.id, day, 2, new Date()))!;
    expect((await db.agentTeamEvent.findUniqueOrThrow({ where: { id } })).chain).toEqual([]);
    expect(await db.agentTeamAlarmSchedule.count({ where: { eventId: id } })).toBe(0);
  });

  it("App B's alarm never names App A's workers", async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    await db.worker.update({ where: { id: liam.id }, data: { role: 'Coordinator' } });
    await stall(['coordinator']);
    await db.agentTaskStallSchedule.upsert({ where: { appId: other.id }, create: { appId: other.id, saturationWakeRoles: ['coordinator'] }, update: { saturationWakeRoles: ['coordinator'] } });
    const id = (await raiseWakeBudgetAlarm(db, other.id, day, 1, new Date()))!;
    expect((await db.agentTeamEvent.findUniqueOrThrow({ where: { id } })).chain).toEqual([]);
  });

  it('only whoever manages the App acknowledges it: a worker named in its chain does not', async () => {
    await db.worker.update({ where: { id: rook.id }, data: { role: 'Coordinator' } });
    await stall(['coordinator']);
    const id = (await raiseWakeBudgetAlarm(db, app.id, day, 1, new Date()))!;
    await expect(M.acknowledgeAlarm({}, { eventId: id }, ctx(holder.id))).rejects.toMatchObject({ extensions: { code: 'ALARM_NOT_IN_CHAIN' } });
    // The woken worker itself (its chain entry) is no owner of this alarm either: only whoever manages the App acknowledges it.
    const s = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: rook.id, family: 'claude', llmModel: 'claude-sonnet-5-5', startedAt: new Date(Date.now() - MIN), updatedAt: new Date() } });
    await expect(
      runAsActor({ workerId: rook.id, agentId: agent.id }, () => M.acknowledgeAlarm({}, { eventId: id }, { ...ctx(holder.id), sessionId: s.id })),
    ).rejects.toMatchObject({ extensions: { code: 'ALARM_NOT_IN_CHAIN' } });
    expect((await M.acknowledgeAlarm({}, { eventId: id }, ctx(manager.id))).acknowledgedAt).not.toBeNull();
    await expect(M.acknowledgeAlarm({}, { eventId: id }, ctx(manager.id))).rejects.toMatchObject({ extensions: { code: 'ALARM_ALREADY_ACKNOWLEDGED' } });
  });

  it('a read that finds the budget spent raises the alarm; a second read the same day raises none and the wake is still withheld', async () => {
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 0 } });
    await dueTask(liam);
    const read = () => Q.dueWakes({}, { appRef: `${org.urn}:team` }, ctx(manager.id));
    const first = await read();
    expect(first.status).toBe('WAKE_BUDGET_EXHAUSTED');
    await eventually(async () => (await alarms(BUDGET)).length === 1);
    expect(await alarms(BUDGET)).toHaveLength(1);
    const second = await read();
    expect(second.status).toBe('WAKE_BUDGET_EXHAUSTED');
    await new Promise((r) => setTimeout(r, 200));
    expect(await alarms(BUDGET)).toHaveLength(1);
  });

  it('a failed alarm write never fails the read and the next read raises it', async () => {
    await db.app.update({ where: { id: app.id }, data: { wakeDailyBudget: 0 } });
    await dueTask(liam);
    const read = () => Q.dueWakes({}, { appRef: `${org.urn}:team` }, ctx(manager.id));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await refuseWakeAlarms();
    expect((await read()).status).toBe('WAKE_BUDGET_EXHAUSTED');
    await eventually(() => log.mock.calls.some((c) => String(c[0]).includes('wake_budget_alarm.failed')));
    expect(log.mock.calls.some((c) => String(c[0]).includes('wake_budget_alarm.failed'))).toBe(true);
    expect(await alarms(BUDGET), 'a failed raise claims nothing').toHaveLength(0);
    expect((await db.appWakeDay.findFirst({ where: { appId: app.id } }))?.alarmRaisedAt ?? null, 'and holds no claim').toBeNull();
    await liftRefusal();
    expect((await read()).status).toBe('WAKE_BUDGET_EXHAUSTED');
    await eventually(async () => (await alarms(BUDGET)).length === 1);
    expect(await alarms(BUDGET)).toHaveLength(1);
  });
});

describe('the setting', () => {
  it('defaults to one hour and refuses a value outside 600..86400 (resolver and database)', async () => {
    const fresh = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Fresh', urn: `${org.urn}:fresh` }, select: { wakeCeilingAlarmSeconds: true } });
    expect(fresh.wakeCeilingAlarmSeconds, 'the default is one hour').toBe(3600);
    for (const bad of [599, 86_401, 1.5]) {
      await expect(M.setAppDeliverySettings({}, { appRef: `${org.urn}:team`, input: { wakeCeilingAlarmSeconds: bad } }, ctx(manager.id))).rejects.toMatchObject({ extensions: { code: 'DELIVERY_SETTINGS_OUT_OF_RANGE' } });
    }
    const ok = await M.setAppDeliverySettings({}, { appRef: `${org.urn}:team`, input: { wakeCeilingAlarmSeconds: 600 } }, ctx(manager.id));
    expect(ok.wakeCeilingAlarmSeconds).toBe(600);
    await expect(db.$executeRaw`UPDATE apps SET wake_ceiling_alarm_seconds = 599 WHERE id = ${app.id}`).rejects.toThrow();
  });
});
