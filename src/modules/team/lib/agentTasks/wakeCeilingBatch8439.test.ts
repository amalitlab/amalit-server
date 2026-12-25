/**
 * #8439 (slice B of #6572) — the wake-ceiling alarm's background pass writes in bounded batches and ends at an overall
 * deadline. The rule these pins hold:
 *
 *  - the sweep (one transaction per BATCH of live workers, their advisory locks taken blocking in one fixed order) and the
 *    hold (one transaction per batch of held workers) write at most `batchSize` workers per transaction;
 *  - the pass has a deadline: a phase starts no new batch once it is past, but always starts ONE (a store slower than the
 *    deadline still advances), the sweep may use at most the first half of the deadline when workers are held, and the
 *    unreached workers are listed in one log line;
 *  - the carry rule: the next pass for the App sweeps on from the first unreached worker and holds the unreached held workers
 *    first, each in id order, so every worker is reached within ceil(n / batchSize) passes: none is skipped forever.
 *
 * The alarms a fast store raises are the ones the per-worker writes raised (wakeLimitAlarms5900.test.ts keeps pinning those).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { recordCeilingHolds } from './wakeLimitAlarms.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';

vi.setConfig({ testTimeout: 60_000 });
const MIN = 60_000;
const T0 = new Date(Date.now() + 2 * 3600_000);
const at = (min: number) => new Date(T0.getTime() + min * MIN);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let appId: string;
let floorMs: number;
let ceilingMs: number;
let workers: string[] = [];

const mkWorkers = async (n: number, prefix = 'W', idOf: (i: number) => string = () => generateId()) => {
  const org = await db.organization.findFirstOrThrow();
  const agent = await db.agent.findFirstOrThrow({ where: { organizationId: org.id } });
  const holder = await db.user.findFirstOrThrow();
  const made = await Promise.all(Array.from({ length: n }, (_, i) =>
    db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: idOf(i), appId, agentId: agent.id, name: `${prefix}${i}`, slug: `${prefix.toLowerCase()}${i}-${generateId().slice(-6)}`, heldByUserId: holder.id, heldAt: new Date() },
      select: { id: true },
    })));
  return made.map((w) => w.id).sort();
};
const episodesOf = async () => (await db.wakeCeilingEpisode.findMany({ where: { appId } })).map((e) => e.workerId).sort();
const alarms = () => db.agentTeamEvent.findMany({ where: { appId, type: 'alarm.wake-ceiling' } });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-10).toLowerCase();
  const user = await db.user.create({ data: { id: generateId(), githubId: 8_439_000 + Math.floor(Math.random() * 1000), githubUsername: `wb-${suffix}`, roles: ['READER'] } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'wb-org', urn: `wb-org-${suffix}.com` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  appId = app.id;
  await db.app.update({ where: { id: appId }, data: { wakeCeilingAlarmSeconds: 600 } });
  const a = await db.app.findUniqueOrThrow({ where: { id: appId }, select: { tickerMinCadenceSeconds: true, wakeCeilingAlarmSeconds: true } });
  floorMs = a.tickerMinCadenceSeconds * 1000;
  ceilingMs = a.wakeCeilingAlarmSeconds * 1000;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS refuse_episode_8439 ON wake_ceiling_episodes');
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS refuse_episode_8439()');
});

/** A store that answers each statement after a fixed delay (the #8439 fixture): every raw statement, model call and transaction start. */
function slowStore(real: typeof db, ms: number, counter: { statements: number; sql: string[] } = { statements: 0, sql: [] }) {
  const delayed = <T extends object>(target: T): T => new Proxy(target, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      if (typeof v === 'function') return (...a: unknown[]) => { counter.statements++; if (Array.isArray(a[0]) && 'raw' in a[0]) counter.sql.push((a[0] as string[]).join('?')); return sleep(ms).then(() => (v as (...x: unknown[]) => unknown).apply(t, a)); };
      if (v && typeof v === 'object') return delayed(v as object);
      return v;
    },
  });
  const store = new Proxy(real, {
    get(t, p, r) {
      if (p === '$transaction') return (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => { counter.statements++; return sleep(ms).then(() => t.$transaction((tx) => fn(delayed(tx)), opts as never)); };
      if (p === '$queryRaw' || p === '$executeRaw') return (...a: unknown[]) => { counter.statements++; return sleep(ms).then(() => (Reflect.get(t, p, r) as (...x: unknown[]) => unknown).apply(t, a)); };
      return Reflect.get(t, p, r);
    },
  }) as typeof db;
  return { store, counter };
}
const passLog = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((c) => { try { return JSON.parse(String(c[0])); } catch { return null; } }).filter((l) => l?.event === 'wake_ceiling_pass.deadline');

describe('#8439 batched sweep and hold', () => {
  it('writes in bounded batches: the sweep and the hold of 60 workers cost a handful of transactions, not one or two each', async () => {
    workers = await mkWorkers(60);
    const spy = vi.spyOn(db, '$transaction');
    await recordCeilingHolds(db, appId, workers, at(0), floorMs, { batchSize: 25 });
    // 60 live workers in batches of 25 is 3 sweep transactions and 3 hold transactions; a worker whose episode is far from the alarm needs no raise.
    expect(spy.mock.calls.length).toBeLessThanOrEqual(8);
    expect(await episodesOf()).toEqual(workers);
  });

  it('a fast store raises the same alarms: one per worker held for the duration, none below it', async () => {
    workers = await mkWorkers(30);
    const early = workers.slice(0, 10);
    const opts = { batchSize: 7 };
    // A poller's passes, every half floor window, so the run is continuous (as wakeLimitAlarms5900.test.ts does).
    const step = floorMs / MIN / 2;
    const end = ceilingMs / MIN;
    for (let m = 0; m < end; m += step) await recordCeilingHolds(db, appId, workers, at(m), floorMs, opts);
    expect(await alarms()).toHaveLength(0);
    await recordCeilingHolds(db, appId, early, at(end), floorMs, opts);
    expect((await alarms()).map((a) => a.subjectWorkerId).sort()).toEqual(early);
    await recordCeilingHolds(db, appId, workers, at(end + step), floorMs, opts);
    expect(await alarms()).toHaveLength(30);
    const eps = await db.wakeCeilingEpisode.findMany({ where: { appId } });
    expect(eps).toHaveLength(30);
    for (const e of eps) { expect(e.heldSince.getTime()).toBe(at(0).getTime()); expect(e.alarmedAt).not.toBeNull(); }
  });

  it('a worker whose hold is in flight is waited for, not skipped, even inside a batch', async () => {
    workers = await mkWorkers(4);
    const [a, b] = workers;
    let release!: () => void; let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const inflight = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wake-ceiling:' + b}))`;
      locked();
      await gate;
    }, { timeout: 30_000 });
    await lockTaken;
    let done = false;
    const pass = recordCeilingHolds(db, appId, workers, at(0), floorMs, { batchSize: 10 }).then(() => { done = true; });
    await sleep(500);
    expect(done, 'the pass waits for the locked worker').toBe(false);
    expect(await episodesOf(), 'nothing of the batch committed while one worker of it is locked').toEqual([]);
    release();
    await inflight; await pass;
    expect(await episodesOf()).toEqual(workers);
  });

  it('passes whose batches overlap but are composed differently (other held subsets, other batch sizes) all finish: the locks of a batch are taken in one fixed order (no deadlock)', async () => {
    workers = await mkWorkers(30);
    // Each pass holds a different, overlapping subset in a different batch size, so no two passes cut the same batches, and
    // the lock sets of their batches cross each other in both directions.
    const subset = (i: number) => workers.filter((_, k) => (k * 7 + i * 3) % 5 !== i % 5);
    // A deadlock rolls a batch back and the worker-by-worker retry would hide it: so no transaction may have rejected at all.
    const rejected: unknown[] = [];
    const watched = new Proxy(db, { get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== '$transaction') return typeof v === 'function' ? v.bind(target) : v;
      return (...a: unknown[]) => (v as (...x: unknown[]) => Promise<unknown>).apply(target, a).catch((e: unknown) => { rejected.push(e); throw e; });
    } }) as typeof db;
    await Promise.all(Array.from({ length: 8 }, (_, i) => recordCeilingHolds(watched, appId, subset(i), at(0), floorMs, { batchSize: 3 + i * 2 })));
    expect(rejected).toEqual([]);
    expect(await episodesOf()).toEqual(workers.filter((w) => Array.from({ length: 8 }, (_, i) => subset(i)).some((s) => s.includes(w))));
  });

  it('the sweep rotation uses one order for sorting and comparing: ids a database collation orders differently are all reached, each once per round', async () => {
    const tag = generateId().slice(-8);
    // Ids that differ in case order differently under a locale collation and in JavaScript.
    const names = ['Bb', 'ba', 'BA', 'bB', 'aB', 'Ab', 'ab', 'AB'];
    workers = await mkWorkers(names.length, 'C', (i) => `${tag}${names[i]}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const starts: string[] = [];
    // A clock that moves 10 ms at every read, so the 1 ms deadline is passed after exactly one batch, whatever the machine's speed.
    let t = 0;
    const clockMs = () => (t += 10);
    for (let pass = 0; pass < names.length; pass++) {
      await recordCeilingHolds(db, appId, [], at(0), floorMs, { batchSize: 1, deadlineMs: 1, clockMs });
      starts.push(passLog(warn).at(-1)?.sweepUnreached?.[0] ?? '(none)');
    }
    // One batch of one worker per pass: the first unreached worker moves along the sorted ring, one step per pass, back to the start.
    const ring = [...workers].sort();
    expect(starts.slice(0, ring.length - 1)).toEqual(ring.slice(1));
    expect(starts[ring.length - 1]).toBe(ring[0]);
  });

  it('one worker whose write fails does not cost the others of its batch their observation; the failure is still thrown', async () => {
    workers = await mkWorkers(6);
    const bad = workers[2]!;
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_episode_8439() RETURNS trigger AS $$ BEGIN
      IF NEW.worker_id = '${bad}' THEN RAISE EXCEPTION 'refused for the test'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe('CREATE TRIGGER refuse_episode_8439 BEFORE INSERT ON wake_ceiling_episodes FOR EACH ROW EXECUTE FUNCTION refuse_episode_8439()');
    await expect(recordCeilingHolds(db, appId, workers, at(0), floorMs, { batchSize: 6 })).rejects.toThrow();
    expect(await episodesOf()).toEqual(workers.filter((w) => w !== bad));
  });
});

describe('#8439 the pass deadline and the carry rule (a slow store: each statement answers after a fixed delay)', () => {
  it('ends at its deadline on a slow store and lists the unreached workers in the log line', async () => {
    workers = await mkWorkers(40);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store } = slowStore(db, 25);
    const t0 = Date.now();
    await recordCeilingHolds(store, appId, workers, at(0), floorMs, { batchSize: 5, deadlineMs: 400 });
    const elapsed = Date.now() - t0;
    // One batch in flight at the deadline completes (about 4 statements of 25 ms); nothing else starts.
    expect(elapsed).toBeLessThan(400 + 600);
    const [line] = passLog(warn);
    expect(line, 'one log line').toBeDefined();
    expect(line.appId).toBe(appId);
    const reached = await episodesOf();
    expect(reached.length).toBeGreaterThan(0);
    expect(reached.length).toBeLessThan(40);
    expect(line.holdUnreached).toEqual(workers.filter((w) => !reached.includes(w)));
    expect(Array.isArray(line.sweepUnreached)).toBe(true);
    expect(JSON.stringify(line)).not.toMatch(/error|message/i);
  });

  it('the next pass picks up the unreached held workers first, in order: every worker is reached, none skipped forever', async () => {
    workers = await mkWorkers(40);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // #8512: the machine's speed no longer decides how far a pass gets. A loaded runner: each of the first seven passes is past its
    // deadline after its first read, so it does one sweep batch and one hold batch; then one pass with time to spare, which holds
    // every worker (the last unreached batch, then the ones reached before). A slow store made this depend on CI's load.
    const loaded = () => { let reads = 0; return () => (reads++ === 0 ? 0 : 10_000); };
    const spare = () => 0;
    // #8512: every pass lies inside ONE quiet window (2 x the floor) of the first. A worker reached early and not again until a later
    // pass has spare time keeps its open episode, as a continuous hold does; one minute a pass (as before) put pass 5 past the 4 min
    // window, so the early episodes ended and their re-hold opened a second episode each (45 or 55 rows for 40 workers).
    const step = floorMs / 8;
    const passAt = (p: number) => new Date(at(0).getTime() + p * step);
    expect(11 * step, 'the last pass is inside the quiet window of the first').toBeLessThan(2 * floorMs);
    let previous: string[] = [];
    let passes = 0;
    for (; passes < 12; passes++) {
      await recordCeilingHolds(db, appId, workers, passAt(passes), floorMs, { batchSize: 5, deadlineMs: 300, clockMs: passes < 7 ? loaded() : spare });
      const now = await episodesOf();
      // Each pass reaches a contiguous run of the sorted list right after what the previous passes reached: in the same order.
      expect(now).toEqual(workers.slice(0, now.length));

      if (passes === 0) expect(now.length, 'the first pass ends at its deadline').toBeLessThan(40);
      if (passes > 0 && now.length < 40) expect(now.length, 'every pass advances').toBeGreaterThan(previous.length);
      previous = now;
      if (now.length === 40) break;
    }
    expect(passLog(warn).length, 'the loaded passes each ended at the deadline').toBe(7);
    expect(previous).toEqual(workers);
    expect(passes).toBeLessThan(12);
  });

  it('the sweep carries on from the first unreached worker, and the log names the rest of the live workers', async () => {
    workers = await mkWorkers(40);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store } = slowStore(db, 15);
    const live = (await db.worker.findMany({ where: { appId }, select: { id: true } })).map((w) => w.id).sort();
    await recordCeilingHolds(store, appId, [], at(0), floorMs, { batchSize: 5, deadlineMs: 250 });
    await recordCeilingHolds(store, appId, [], at(1), floorMs, { batchSize: 5, deadlineMs: 250 });
    const [first, second] = passLog(warn);
    expect(first.sweepUnreached.length).toBeGreaterThan(0);
    // The first pass left a suffix of the sorted live workers. The second started where the first stopped, so the first worker it
    // did not reach is further on by exactly what it reached (it then wraps round to the front, so the count is the same).
    const reachedFirst = live.length - first.sweepUnreached.length;
    expect(first.sweepUnreached).toEqual(live.slice(reachedFirst));
    const reachedSecond = live.length - second.sweepUnreached.length;
    expect(reachedSecond).toBeGreaterThan(0);
    expect(second.sweepUnreached[0]).toBe(live[(reachedFirst + reachedSecond) % live.length]);
  });

  it('a store slower than the whole deadline still advances: each phase starts one batch per pass', async () => {
    workers = await mkWorkers(12);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store } = slowStore(db, 40);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await recordCeilingHolds(store, appId, workers, at(0), floorMs, { batchSize: 4, deadlineMs: 1 });
    expect(await episodesOf()).toEqual(workers.slice(0, 4));
    // The sweep, too, did its one batch of 4 and left the other 8 live workers.
    expect(passLog(warn)[0].sweepUnreachedCount).toBe(8);
    await recordCeilingHolds(store, appId, workers, at(1), floorMs, { batchSize: 4, deadlineMs: 1 });
    expect(await episodesOf()).toEqual(workers.slice(0, 8));
  });

  it('with workers to hold, the sweep uses at most the first half of the deadline: the holds, which raise the alarms, are not starved by it', async () => {
    workers = await mkWorkers(80);
    const held = workers.slice(0, 40);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store } = slowStore(db, 20);
    await recordCeilingHolds(store, appId, held, at(0), floorMs, { batchSize: 5, deadlineMs: 700 });
    // The sweep of 80 live workers would run past the whole deadline (16 batches of about 3 statements); its half leaves the holds time for more than their one guaranteed batch.
    expect((await episodesOf()).length).toBeGreaterThanOrEqual(10);
  });

  it('a batch takes its workers\' advisory locks in one fixed order, blocking: by lock key, then id', async () => {
    workers = await mkWorkers(6);
    const { store, counter } = slowStore(db, 0);
    await recordCeilingHolds(store, appId, workers, at(0), floorMs, { batchSize: 3 });
    const locks = counter.sql.filter((q) => q.includes('pg_advisory_xact_lock'));
    expect(locks.length).toBeGreaterThanOrEqual(4); // two sweep batches and two hold batches
    for (const q of locks) expect(q).toMatch(/ORDER BY hashtext\('wake-ceiling:' \|\| id\), id OFFSET 0/);
    expect(locks.every((q) => !q.includes('pg_try_advisory'))).toBe(true);
  });

  it('a worker whose batch fails runs alone from then on: a stuck one does not starve the healthy workers it shared a batch with', async () => {
    workers = await mkWorkers(12);
    const bad = workers[0]!;
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse_episode_8439() RETURNS trigger AS $$ BEGIN
      IF NEW.worker_id = '${bad}' THEN RAISE EXCEPTION 'refused for the test'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe('CREATE TRIGGER refuse_episode_8439 BEFORE INSERT ON wake_ceiling_episodes FOR EACH ROW EXECUTE FUNCTION refuse_episode_8439()');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let t = 0;
    const clockMs = () => (t += 10);
    // Batches of 3, one batch per pass (deadline passed after the first). Pass 1 fails on the first batch: its other two workers are
    // retried singly only until the deadline, which has passed, so they are carried; the failed batch's workers then run alone, each in its place in the rotation.
    await expect(recordCeilingHolds(db, appId, workers, at(0), floorMs, { batchSize: 3, deadlineMs: 1, clockMs })).rejects.toThrow();
    expect(passLog(warn).at(-1).holdUnreachedCount).toBe(12); // the failed batch's three and the nine never started: all listed
    // Over enough passes every healthy worker is reached although the refused worker fails each time it is tried; it then runs alone.
    for (let i = 0; i < 12; i++) await recordCeilingHolds(db, appId, workers, at(0), floorMs, { batchSize: 3, deadlineMs: 1, clockMs }).catch(() => undefined);
    expect(await episodesOf()).toEqual(workers.filter((w) => w !== bad));
  });

  it('a batch failure that its worker-by-worker retry recovers does not make the pass throw', async () => {
    workers = await mkWorkers(4);
    let failedOnce = false;
    const flaky = new Proxy(db, { get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== '$transaction') return typeof v === 'function' ? v.bind(target) : v;
      return (...a: unknown[]) => {
        if (!failedOnce && a.length && typeof a[0] === 'function') { failedOnce = true; return Promise.reject(new Error('transient')); }
        return (v as (...x: unknown[]) => unknown).apply(target, a);
      };
    } }) as typeof db;
    await expect(recordCeilingHolds(flaky, appId, workers, at(0), floorMs, { batchSize: 4 })).resolves.toEqual([]);
    expect(await episodesOf()).toEqual(workers);
  });

  it('a failing sweep batch is retried worker by worker only until the sweep\'s half of the deadline, not the whole deadline', async () => {
    workers = await mkWorkers(4);
    let failedOnce = false;
    const flaky = new Proxy(db, { get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== '$transaction') return typeof v === 'function' ? v.bind(target) : v;
      return (...a: unknown[]) => {
        if (!failedOnce) { failedOnce = true; return Promise.reject(new Error('transient')); }
        return (v as (...x: unknown[]) => unknown).apply(target, a);
      };
    } }) as typeof db;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let reads = 0;
    // The pass starts at 0; every later read is 60: past the sweep's half (50) of the 100 ms deadline, before the whole of it.
    const clockMs = () => (reads++ === 0 ? 0 : 60);
    await expect(recordCeilingHolds(flaky, appId, workers, at(0), floorMs, { batchSize: 4, deadlineMs: 100, clockMs })).rejects.toThrow('transient'); // the retry did not run (a retry that recovered would not throw)
    expect(await episodesOf()).toEqual(workers); // the holds still ran
  });

  it('the deadline is capped at half the quiet window (it bounds one pass; the revisit time is in consecutiveDeadlinePasses of the log line)', async () => {
    workers = await mkWorkers(40);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let t = 0;
    const clockMs = () => (t += 100);
    // floor 1000 ms: quiet window 2000 ms, so the cap is 1000 ms whatever is asked for.
    await recordCeilingHolds(db, appId, workers, at(0), 1000, { batchSize: 5, deadlineMs: 20_000, clockMs });
    expect(passLog(warn)[0].deadlineMs).toBe(1000);
  });

  it('a sweep batch that failed and ran out of time is not carried: the next sweep starts after it, not at it', async () => {
    workers = await mkWorkers(6);
    let failedOnce = false;
    const flaky = new Proxy(db, { get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== '$transaction') return typeof v === 'function' ? v.bind(target) : v;
      return (...a: unknown[]) => {
        if (!failedOnce) { failedOnce = true; return Promise.reject(new Error('transient')); }
        return (v as (...x: unknown[]) => unknown).apply(target, a);
      };
    } }) as typeof db;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let t = 0;
    const clockMs = () => (t += 10);
    await expect(recordCeilingHolds(flaky, appId, [], at(0), floorMs, { batchSize: 3, deadlineMs: 1, clockMs })).rejects.toThrow('transient');
    // The failed batch is workers[0..2]; the sweep carries on from the batch after it. Carried at it, the same batch would fail again for ever.
    expect(passLog(warn)[0].sweepUnreached).toEqual(workers.slice(3));
  });

  it('a hold batch that failed once and was recovered by the worker-by-worker retry does not make the pass throw', async () => {
    workers = await mkWorkers(4);
    let calls = 0;
    const flaky = new Proxy(db, { get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (prop !== '$transaction') return typeof v === 'function' ? v.bind(target) : v;
      return (...a: unknown[]) => {
        calls += 1;
        // The sweep of the 4 live workers is the first transaction; the hold batch is the second.
        if (calls === 2) return Promise.reject(new Error('transient'));
        return (v as (...x: unknown[]) => unknown).apply(target, a);
      };
    } }) as typeof db;
    await expect(recordCeilingHolds(flaky, appId, workers, at(0), floorMs, { batchSize: 4 })).resolves.toEqual([]);
    expect(await episodesOf()).toEqual(workers);
  });

  it('a pass that finishes in time logs nothing and clears the carry: the next pass starts from the front again', async () => {
    workers = await mkWorkers(12);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await recordCeilingHolds(db, appId, workers, at(0), floorMs, { batchSize: 5 });
    expect(passLog(warn)).toHaveLength(0);
    expect(await episodesOf()).toEqual(workers);
  });
});
