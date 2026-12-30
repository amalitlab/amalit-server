/**
 * #5900 — the alarms for the two emergency brakes on wakes (Holger, 2026-12-02, team chat #168174; rulings QBO/QBP/QBQ,
 * 2026-12-06): hitting the wake-rate ceiling (cor:agt:080:13) or the daily wake budget (cor:agt:080:15) raises an ordinary
 * alarm, open until acknowledged, on the seam the post-limit and saturation alarms already use (an `agent_team_events`
 * row, a chain, `agent_team_alarm_schedule`).
 *
 * CEILING (`alarm.wake-ceiling`, follows the post-limit route): a "hit" is a SUSTAINED run, not a single batched wait. Each
 * skip of a due, non-stop wake by the cadence floor calls {@link recordCeilingHolds}; it upserts the worker's one open
 * `wake_ceiling_episodes` row, and once the row's `last_held_at - held_since` reaches the App's `wakeCeilingAlarmSeconds`
 * the alarm is raised ONCE for the episode (once per episode, QBQ). Two full floor-length windows with no skip end the
 * episode; the next sustained run is a new episode. Recipients: the reporting line, nearest first, escalating one member
 * per `deliveryDarkAlarmWindowSeconds`; App managers only when the line is empty (`darkAlarmChain`).
 *
 * BUDGET (`alarm.wake-budget`, follows the saturation route): once per (App, UTC day), claimed on
 * `app_wake_days.alarm_raised_at` in the same transaction that writes the event. Recipients: the workers whose role the
 * App lists in `saturation_wake_roles` at the raise, all woken at once; only whoever manages the App acknowledges it.
 * An empty list writes the alarm and wakes nobody (QBP's named risk).
 *
 * Neither call is made inside the wake path's budget-locked transaction, and neither may fail the wake: the callers log a
 * failure (ids and code only) and the condition retries on the next pass (ceiling: `alarmed_at` still null; budget: the
 * day's claim still unset). A write failure rolls its own claim back, so a failed raise is never recorded as raised.
 */

import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { trackUsageWrite } from '../../../../shared/lib/pendingUsageWrites.js';
import { isSerializationFailure } from '../../../../shared/lib/serializableRetry.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { darkAlarmChain } from '../../../platform/lib/agentTasks/alarmChain.js';
import { WAKE_BUDGET_EVENT_TYPE, WAKE_CEILING_EVENT_TYPE, type AlarmChain } from '../../../platform/lib/agentTasks/events.js';

const partyJson = (p: AlarmChain[number]): Prisma.InputJsonObject =>
  p.workerId ? { workerId: p.workerId } : { userId: p.userId as string, ...(p.via ? { via: p.via } : {}) };

/**
 * How long without a skip ends an episode: TWO floor windows, not one. A delivery sits between the last skip of one window and
 * the first of the next, so across it the gap is about two poll intervals; with a poll slower than half the floor a one-window
 * rule would end every episode at each delivery and a real sustained hold would never alarm (QA, #6526 F2).
 */
const quietWindowMs = (floorMs: number): number => 2 * floorMs;

/** The App's liveness, read under a share lock so an uninstall or delete in flight is waited for (as saturation.ts does). */
async function liveApp(tx: Prisma.TransactionClient, appId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM apps a LEFT JOIN organizations o ON o.id = a.organization_id
    WHERE a.id = ${appId} AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL AND (a.organization_id IS NULL OR o.deleted_at IS NULL)
    FOR SHARE OF a`;
  return rows.length > 0;
}

/**
 * #8439 (slice B of #6572): the pass writes in bounded batches and ends at an overall deadline.
 *
 * - BATCH: at most `WAKE_CEILING_BATCH_SIZE` (25) workers per transaction, in the sweep and in the hold. A batch's advisory
 *   locks are taken BLOCKING and in one fixed order (the lock key's order, then the id), so two passes whose batches overlap
 *   wait for each other and never deadlock; a worker whose hold is in flight is waited for, never skipped. 25 keeps the locks one
 *   transaction holds few and bounds how long a held worker waits behind a sweep batch to a few statements.
 * - DEADLINE: `WAKE_CEILING_PASS_DEADLINE_MS` (20 s) for the pass. A phase starts no new batch once past it, but ALWAYS starts
 *   one, so a store slower than the deadline still advances. A batch in flight completes (its own transaction timeout bounds it).
 *   When workers are held, the sweep (housekeeping) may use only the first half of the deadline, so the holds, which raise
 *   the alarms, are never starved by it.
 * - CARRY (per App, in this process's memory; a restart resets it, and nothing here is a durable queue; the bound below assumes the
 *   one long-lived poller process the wake poll runs in: with several processes or constant restarts each pass starts from the front): the sweep goes on next pass from the
 *   first worker it did not reach (wrapping round to the front), and the held workers it did not reach go FIRST next pass, each
 *   in id order. A healthy worker still held is therefore reached within ceil(n / batch size) passes: none is skipped forever.
 *   A worker whose batch failed runs ALONE from then on (kept in the carry until it succeeds), in its place in the same rotation:
 *   a persistent failure costs one transaction per pass for that worker and nothing for the others. The
 *   unreached workers of a pass are listed in one log line (ids only).
 * - Continuity: an episode ends when a worker goes unobserved for the quiet window (2 x the cadence floor), so a worker reached only
 *   every ceil(n / batch size) passes must still be reached inside it. `consecutiveDeadlinePasses` in the log line is the carry's
 *   age: when it nears the quiet window divided by the poll interval, raise the batch size or the deadline (both are options).
 * - Why skipping is safe (#6526): the watermark rule needs a worker's lock WAITED FOR before its hold is judged, and every hold
 *   still does that under its own batch's locks. The sweep only closes stale episodes early; a worker it did not reach keeps its
 *   open episode, and its next hold (or the carried sweep) closes it at that pass's time, exactly as if the sweep had not run,
 *   because a hold already ends its own stale episode before it upserts. The carry map is per process and a concurrent pass for
 *   the same App may overwrite it; the worst case is a repeated or reordered batch, never a skipped worker for good.
 */
export const WAKE_CEILING_BATCH_SIZE = 25;
export const WAKE_CEILING_PASS_DEADLINE_MS = 20_000;
/** The most ids one log line lists; the line also carries the counts. */
const LOGGED_IDS = 200;

export interface CeilingPassOptions {
  /** Workers per transaction (default {@link WAKE_CEILING_BATCH_SIZE}). */
  readonly batchSize?: number;
  /** The pass's overall deadline in milliseconds (default {@link WAKE_CEILING_PASS_DEADLINE_MS}). */
  readonly deadlineMs?: number;
  /** The clock, in milliseconds (tests). */
  readonly clockMs?: () => number;
}

/** What one App's next pass starts with: the first sweep worker not reached, and the held workers not reached, in order. */
interface PassCarry { sweepFrom: string | null; holdFirst: string[]; solo: string[]; passes: number }
const carryByApp = new Map<string, PassCarry>();

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/**
 * Take the advisory locks of `workerIds` blocking, in the one order every batch uses: by lock key, then id. The order rests on the
 * ordered subquery (OFFSET 0 keeps the planner from flattening it) being evaluated row by row in that order, which PostgreSQL does
 * in practice for a plain sort feeding a select-list function but does not document; `wakeCeilingBatch8439.test.ts` pins the SQL
 * and runs overlapping passes against it.
 */
async function lockWorkers(tx: Prisma.TransactionClient, workerIds: string[]): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext('wake-ceiling:' || s.id))
    FROM (SELECT id FROM unnest(${workerIds}::text[]) AS id ORDER BY hashtext('wake-ceiling:' || id), id OFFSET 0) s`; // OFFSET 0: stops the planner flattening the subquery, which would lose the order the locks are taken in
}

/** Whether an episode held this long is sustained: past the App's threshold AND past one full floor window. */
const sustained = (heldMs: number, thresholdSeconds: number, floorMs: number): boolean => !(heldMs < thresholdSeconds * 1000 || heldMs <= floorMs);

/**
 * Record that `workerIds` each had a due, non-stop wake held by the cadence floor at `now`, and raise the ceiling alarm for
 * every worker whose episode has now been sustained for the App's `wakeCeilingAlarmSeconds`. Returns the ids of the alarms
 * this call raised. A worker's failure is thrown after the others are tried, so the caller sees it.
 */
export async function recordCeilingHolds(db: PrismaClient, appId: string, workerIds: string[], now: Date, floorMs: number, options: CeilingPassOptions = {}): Promise<string[]> {
  const nowNaive = toNaiveUtc(now);
  const quietMs = quietWindowMs(floorMs);
  const requested = options.batchSize ?? WAKE_CEILING_BATCH_SIZE;
  const batchSize = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : WAKE_CEILING_BATCH_SIZE;
  const clock = options.clockMs ?? Date.now;
  const started = clock();
  const wanted = options.deadlineMs ?? WAKE_CEILING_PASS_DEADLINE_MS;
  // The deadline never exceeds half the quiet window (2 x the floor): a worker unreached for longer than that could lose its episode
  // and so its alarm, which would make the deadline the thing that suppresses what the pass is for.
  const deadlineLimit = Math.max(1, Math.floor(quietMs / 2));
  const deadline = started + Math.min(Number.isFinite(wanted) && wanted > 0 ? wanted : WAKE_CEILING_PASS_DEADLINE_MS, deadlineLimit);
  const held = [...new Set(workerIds)].sort();
  // The sweep is housekeeping: with workers to hold it may use only the first half of the time.
  const sweepDeadline = held.length ? started + Math.floor((deadline - started) / 2) : deadline;
  const carry = carryByApp.get(appId);
  let failure: unknown = null;
  let sweepUnreached: string[] = [];
  // An open episode with two full floor-length windows since its last skip is over, ended at THIS pass's time (the durable
  // ordering fact: no observation older than it can later start or extend anything). Judged for every worker of the App, so a
  // worker no longer held is closed by the next pass for anyone (restart recovery too). Each batch of workers is closed in
  // one short transaction under their advisory locks, taken BLOCKING in a fixed order: a worker whose hold is in flight is
  // waited for, never skipped, because a skipped worker would leave no watermark and its delayed holds could later backdate
  // an alarm (#6526 Beckett P2), and that includes a worker whose first episode is not yet committed. A batch that fails is
  // tried again worker by worker, so one worker's failure costs the others nothing.
  try {
    // EVERY live worker of the App, not only those with an open episode: a worker whose FIRST hold is in flight has no committed
    // episode to select yet, and a sweep that did not wait for it would leave no watermark (#6526 Beckett/Dara P2).
    const live = (await db.$queryRaw<{ workerId: string }[]>`
      SELECT id AS "workerId" FROM workers WHERE app_id = ${appId} AND retired_at IS NULL`).map((r) => r.workerId)
      // Sorted HERE, not by the database: the rotation below compares ids with JavaScript's order, and a database collation
      // (or mixed-case ids) may order them differently, which would break the "reached within ceil(n / batch size) passes" bound.
      .sort();
    const from = carry?.sweepFrom ?? null;
    const order = from === null ? live : [...live.filter((id) => id >= from), ...live.filter((id) => id < from)];
    const sweepBatch = (ids: string[]) => db.$transaction(async (tx) => {
      await lockWorkers(tx, ids);
      await tx.$executeRaw`
        UPDATE wake_ceiling_episodes SET ended_at = ${nowNaive}::timestamp
        WHERE worker_id = ANY (${ids}::text[]) AND ended_at IS NULL
          AND last_held_at + (${quietMs}::double precision * interval '1 millisecond') < ${nowNaive}::timestamp`;
    }, { timeout: 30_000, maxWait: 10_000 });
    const batches = chunks(order, batchSize);
    for (let i = 0; i < batches.length; i++) {
      if (i > 0 && clock() >= sweepDeadline) { for (const b of batches.slice(i)) for (const id of b) sweepUnreached.push(id); break; }
      const ids = batches[i]!;
      try { await sweepBatch(ids); } catch (err) {
        // The batch's failure is thrown only if a worker's own retry fails too (or the time ran out): a transient failure the retry recovered costs nothing.
        for (const id of ids) {
          // Out of time: this batch's workers are NOT carried (the carry would start the next sweep at the batch that just failed and
          // fail again, forever); the ring moves on past it, and each of its workers' own hold closes its stale episode.
          if (clock() >= sweepDeadline) { failure ??= err; continue; }
          try { await sweepBatch([id]); } catch (e) { failure ??= e; }
        }
      }
    }
  } catch (err) {
    // The sweep is housekeeping: the hold ends its own workers' stale episodes, so a failure here never costs a worker its pass.
    failure ??= err;
  }
  // The held workers the last pass did not reach go first, in the order that pass would have taken them; the others after, in id
  // order. The carry is the whole tail the last pass left, so the order rotates round the workers pass by pass.
  const heldSet = new Set(held);
  const first = (carry?.holdFirst ?? []).filter((id) => heldSet.has(id));
  const placed = new Set(first);
  const ordered = [...first, ...held.filter((id) => !placed.has(id))];
  // A worker whose batch failed (a stuck lock, a refused write) runs ALONE from then on, until a pass reaches it and it succeeds, so
  // a persistent failure costs only its own worker and never the healthy workers it used to share a batch with. It keeps its place in
  // the one rotation, so it neither takes the front of every pass nor waits behind the others for ever.
  const solo = new Set((carry?.solo ?? []).filter((id) => heldSet.has(id)));
  const holdFailed: string[] = [];
  const raised: string[] = [];
  const holdUnreached: string[] = [];
  const batches: string[][] = [];
  let open: string[] = [];
  for (const id of ordered) {
    if (solo.has(id)) { if (open.length) batches.push(open); open = []; batches.push([id]); continue; }
    open.push(id);
    if (open.length >= batchSize) { batches.push(open); open = []; }
  }
  if (open.length) batches.push(open);
  for (let i = 0; i < batches.length; i++) {
    if (i > 0 && clock() >= deadline) { for (const b of batches.slice(i)) for (const id of b) holdUnreached.push(id); break; }
    const ids = batches[i]!;
    const one = async (group: string[]) => {
      const candidates = await holdBatch(db, appId, group, now, floorMs);
      // Not bounded by the deadline, on purpose: a hold that committed and is sustained is the very thing the pass is for, and its
      // raise is at most one batch's worth (25) of short transactions; a raise skipped here would only wait for the next pass.
      for (const workerId of candidates) {
        try {
          const id = await raiseCeiling(db, appId, workerId, now, floorMs);
          if (id) raised.push(id);
        } catch (err) {
          // A raise that lost a race (another pass, or an account merge naming a chain member) aborts as a serialization failure:
          // the hold is already committed, so the next pass judges the episode again.
          if (!isSerializationFailure(err)) failure ??= err;
        }
      }
    };
    try { await one(ids); } catch (err) {
      if (ids.length === 1) { holdFailed.push(ids[0]!); failure ??= err; continue; }
      // A batch that failed is tried again worker by worker (bounded by the deadline), so one worker's failure costs the others
      // nothing; a store that fails every statement gives up at the deadline rather than retrying all of them.
      for (const id of ids) {
        if (clock() >= deadline) { holdUnreached.push(id); holdFailed.push(id); failure ??= err; continue; }
        try { await one([id]); } catch (e) { holdFailed.push(id); failure ??= e; }
      }
    }
  }
  if (sweepUnreached.length || holdUnreached.length || holdFailed.length) {
    const passes = (carry?.passes ?? 0) + 1;
    // A solo worker stays solo until a pass reaches it and it succeeds; the ones this pass never reached stay on the list.
    const nextSolo = [...new Set([...[...solo].filter((id) => holdUnreached.includes(id)), ...holdFailed])];
    carryByApp.set(appId, { sweepFrom: sweepUnreached[0] ?? null, holdFirst: holdUnreached, solo: nextSolo, passes });
    // Ids and counts only: the workers this pass did not reach before its deadline, which the next pass starts with.
    if (sweepUnreached.length || holdUnreached.length) console.warn(JSON.stringify({
      event: 'wake_ceiling_pass.deadline', appId, deadlineMs: deadline - started, consecutiveDeadlinePasses: passes,
      sweepUnreachedCount: sweepUnreached.length, sweepUnreached: sweepUnreached.slice(0, LOGGED_IDS),
      holdUnreachedCount: holdUnreached.length, holdUnreached: holdUnreached.slice(0, LOGGED_IDS),
    }));
  } else carryByApp.delete(appId);
  if (failure) throw failure;
  return raised;
}

/**
 * One batch of holds in ONE transaction: the App's liveness, the live workers among `workerIds`, their advisory locks (blocking,
 * in the one fixed order), the watermark of each, the end of each one's stale episode, and the upsert of every observation.
 * Returns the workers whose episode is now sustained and not yet alarmed, in id order: the only ones a raise can concern, so the
 * others cost no second transaction (the raise judges again, under the episode's row lock, with the same rule).
 * The observation is committed on its own, so a failed alarm write after it never rolls the hold back: the next pass sees the
 * same continuous run and retries the raise (an episode is never lost to a failed event insert).
 */
async function holdBatch(db: PrismaClient, appId: string, workerIds: string[], now: Date, floorMs: number): Promise<string[]> {
  const nowNaive = toNaiveUtc(now);
  const quietMs = quietWindowMs(floorMs);
  return db.$transaction(async (tx): Promise<string[]> => {
    if (!(await liveApp(tx, appId))) return [];
    const liveRows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM workers WHERE app_id = ${appId} AND retired_at IS NULL AND id = ANY (${workerIds}::text[]) ORDER BY id`;
    const live = liveRows.map((r) => r.id);
    if (!live.length) return [];
    // One pass at a time per worker: two passes cannot both find "no open episode" and then stitch their separate runs into one.
    await lockWorkers(tx, live);
    // #6671 — the cutoff: an observation older than one quiet window before the DATABASE clock records nothing, for the whole
    // batch (one pass has one `now`). An empty sweep that found no episode leaves no ordering fact, so a first observation
    // delayed past the quiet window between its clock read and these locks could otherwise start and extend an episode dated
    // before that sweep and raise a backdated alarm. Read HERE, after every wait above, with `clock_timestamp()` (`now()` is the
    // transaction's start, before the waits), on the database's clock so a skewed app host cannot move it. Bounds backdating to
    // one quiet window (Ada's ruling A, chat #204450); a dropped observation is re-observed by the next pass. It is read in the
    // SAME statement as the watermark below (one row per live worker, via the left join), so the hold gains no database
    // operation (#7101 budget).
    // A durable per-worker watermark: an observation not newer than a CLOSED episode's end (its last skip plus the quiet window) is a late pass that arrived after
    // a newer run closed; it must not resurrect or re-open history, so it records nothing.
    const closed = await tx.$queryRaw<{ workerId: string; last: Date | null; stale: boolean }[]>`
      SELECT w.id AS "workerId", max(e.ended_at) AS last,
             ${nowNaive}::timestamp < ((clock_timestamp() AT TIME ZONE 'UTC') - (${quietMs}::double precision * interval '1 millisecond')) AS stale
      FROM unnest(${live}::text[]) AS w(id)
      LEFT JOIN wake_ceiling_episodes e ON e.worker_id = w.id AND e.ended_at IS NOT NULL
      GROUP BY w.id`;
    if (closed.length === 0 || closed.some((c) => c.stale !== false)) return [];
    const tooLate = new Set(closed.filter((c) => c.last && c.last.getTime() > now.getTime()).map((c) => c.workerId));
    const ids = live.filter((id) => !tooLate.has(id));
    if (!ids.length) return [];
    // Ended here too, under each worker's own row, so a concurrent pass cannot extend an episode this one found over.
    await tx.$executeRaw`
      UPDATE wake_ceiling_episodes SET ended_at = ${nowNaive}::timestamp
      WHERE worker_id = ANY (${ids}::text[]) AND ended_at IS NULL
        AND last_held_at + (${quietMs}::double precision * interval '1 millisecond') < ${nowNaive}::timestamp`;
    // The partial unique index decides a race between two passes: the loser's insert becomes the update. A late pass (its
    // `now` older than the episode) never moves `held_since` back: only `last_held_at` moves, and only forward.
    const episodeIds = ids.map(() => generateId());
    const rows = await tx.$queryRaw<{ workerId: string; heldSince: Date; lastHeldAt: Date; alarmedAt: Date | null }[]>`
      INSERT INTO wake_ceiling_episodes (id, app_id, worker_id, held_since, last_held_at)
      SELECT e.id, ${appId}, e.worker_id, ${nowNaive}::timestamp, ${nowNaive}::timestamp
      FROM unnest(${episodeIds}::text[], ${ids}::text[]) AS e(id, worker_id)
      ON CONFLICT (worker_id) WHERE ended_at IS NULL
      DO UPDATE SET last_held_at = GREATEST(wake_ceiling_episodes.last_held_at, EXCLUDED.last_held_at)
      RETURNING worker_id AS "workerId", held_since AS "heldSince", last_held_at AS "lastHeldAt", alarmed_at AS "alarmedAt"`;
    const app = await tx.app.findUniqueOrThrow({ where: { id: appId }, select: { wakeCeilingAlarmSeconds: true } });
    return rows
      .filter((r) => !r.alarmedAt && now.getTime() >= r.lastHeldAt.getTime() && sustained(r.lastHeldAt.getTime() - r.heldSince.getTime(), app.wakeCeilingAlarmSeconds, floorMs))
      .map((r) => r.workerId)
      .sort();
  }, { timeout: 30_000, maxWait: 10_000 });
}

async function raiseCeiling(db: PrismaClient, appId: string, workerId: string, now: Date, floorMs: number): Promise<string | null> {
  const nowNaive = toNaiveUtc(now);
  return db.$transaction(async (tx): Promise<string | null> => {
    if (!(await liveApp(tx, appId))) return null;
    // Lock the episode row FIRST, then judge it (a competing pass that raised the alarm has committed or is waited for).
    const [ep] = await tx.$queryRaw<{ id: string; heldSince: Date; lastHeldAt: Date; alarmedAt: Date | null }[]>`
      SELECT id, held_since AS "heldSince", last_held_at AS "lastHeldAt", alarmed_at AS "alarmedAt"
      FROM wake_ceiling_episodes WHERE worker_id = ${workerId} AND ended_at IS NULL FOR UPDATE`;
    // A stale pass (older than the episode's latest observation) never raises: the newer pass decides, with its own clock.
    if (!ep || ep.alarmedAt || now.getTime() < ep.lastHeldAt.getTime()) return null;
    const app = await tx.app.findUniqueOrThrow({
      where: { id: appId },
      select: { id: true, organizationId: true, ownerUserId: true, wakeCeilingAlarmSeconds: true, deliveryDarkAlarmWindowSeconds: true },
    });
    const heldMs = ep.lastHeldAt.getTime() - ep.heldSince.getTime();
    // SUSTAINED: past the App's threshold AND past one full floor window, so the polls of one ordinary batched wait (at most
    // one floor long, whatever the threshold) never raise it; only holds window after window do.
    if (!sustained(heldMs, app.wakeCeilingAlarmSeconds, floorMs)) return null;
    const chain = await darkAlarmChain(tx, app, workerId);
    const eventId = generateId();
    // Numbers only: never a worker's channel, ticker or message.
    const payload: Prisma.InputJsonObject = { heldSeconds: Math.floor(heldMs / 1000), sustainedSeconds: app.wakeCeilingAlarmSeconds, floorSeconds: Math.round(floorMs / 1000) };
    await tx.$executeRaw`
      INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
      VALUES (${eventId}, ${appId}, ${WAKE_CEILING_EVENT_TYPE}, NULL, ${workerId}, 'alarm', ${JSON.stringify(chain.map(partyJson))}::jsonb,
              ${JSON.stringify(payload)}::jsonb, ${nowNaive}::timestamp, NULL)`;
    await tx.$executeRaw`UPDATE wake_ceiling_episodes SET alarmed_at = ${nowNaive}::timestamp, event_id = ${eventId} WHERE id = ${ep.id} AND alarmed_at IS NULL`;
    // cor:agt:050:19 — the nearest owner is woken now; owner i falls due i windows later, unless acknowledged first.
    const windowMs = app.deliveryDarkAlarmWindowSeconds * 1000;
    await tx.agentTeamAlarmSchedule.createMany({
      data: chain.map((_, i) => ({ eventId, chainIndex: i, dueAt: new Date(now.getTime() + i * windowMs), wokenAt: i === 0 ? now : null })),
    });
    return eventId;
    // SERIALIZABLE like `raiseStallAlarm` and the dark-worker raise: the chain names sealed manager users and `mergeUsers`
    // refuses to merge an account named in an open alarm, so a raise racing a merge is a read-write cycle Postgres aborts on
    // one side (handled by the caller as a lost race).
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000, maxWait: 10_000 });
}

/**
 * Raise the day's budget alarm for `appId`, unless this UTC day already has one. `day` is the UTC date the budget was spent.
 * Returns the alarm's id, or null (already raised today, or the App is gone). The claim and the event commit together.
 */
export async function raiseWakeBudgetAlarm(db: PrismaClient, appId: string, day: Date, withheld: number, now: Date): Promise<string | null> {
  const dayLit = day.toISOString().slice(0, 10);
  const nowNaive = toNaiveUtc(now);
  return db.$transaction(async (tx): Promise<string | null> => {
    if (!(await liveApp(tx, appId))) return null;
    const claimed = await tx.$executeRaw(Prisma.sql`
      INSERT INTO app_wake_days (app_id, day, wakes, alarm_raised_at) VALUES (${appId}, ${dayLit}::date, 0, ${nowNaive}::timestamp)
      ON CONFLICT (app_id, day) DO UPDATE SET alarm_raised_at = EXCLUDED.alarm_raised_at
      WHERE app_wake_days.alarm_raised_at IS NULL`);
    if (claimed === 0) return null;
    // As the saturation alarm (cor:agt:060:16): who is woken is decided HERE, from the App's list as it stands now.
    const woken = await tx.$queryRaw<{ id: string }[]>`
      SELECT w.id FROM workers w
      JOIN agent_task_stall_schedule s ON s.app_id = w.app_id
      WHERE w.app_id = ${appId} AND w.retired_at IS NULL AND lower(w.role) = ANY (s.saturation_wake_roles)
      ORDER BY w.id`;
    const chain = woken.map((w) => ({ workerId: w.id }));
    const eventId = generateId();
    const payload: Prisma.InputJsonObject = { day: dayLit, withheld };
    await tx.$executeRaw`
      INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
      VALUES (${eventId}, ${appId}, ${WAKE_BUDGET_EVENT_TYPE}, NULL, NULL, 'alarm', ${JSON.stringify(chain)}::jsonb,
              ${JSON.stringify(payload)}::jsonb, ${nowNaive}::timestamp, NULL)`;
    if (chain.length) {
      await tx.agentTeamAlarmSchedule.createMany({ data: chain.map((_, i) => ({ eventId, chainIndex: i, dueAt: now, wokenAt: now })) });
    }
    return eventId;
  }, { timeout: 30_000, maxWait: 10_000 });
}

/**
 * Run an alarm write off the wake path (acceptance 4: an alarm write never delays or fails a decided wake). Returns at once;
 * a rejection is logged (ids and code only) and the condition retries on the next pass, since the claim is durable.
 *
 * #7223: the catch-and-log wrapper is registered with the usage-write tracker of `db`, the client the work writes through,
 * so a test boundary (cleanDb, the db-ops budget's `ask`) can wait for it. `work` is handed that same `db` (#7238), so the
 * client the tracker registers under is the client the work writes through, by construction. Nothing on the wake path waits on the tracker.
 */
export function runAlarmInBackground(db: PrismaClient, kind: 'ceiling' | 'budget', appId: string, work: (db: PrismaClient) => Promise<unknown>): void {
  trackUsageWrite(db, (async () => { try { await work(db); } catch (err) { logWakeAlarmFailure(kind, appId, err); } })());
}

/** Log a failed raise: ids and the error's name only (never its message, which can carry SQL). */
export function logWakeAlarmFailure(kind: 'ceiling' | 'budget', appId: string, err: unknown): void {
  console.error(JSON.stringify({ event: `wake_${kind}_alarm.failed`, appId, error: err instanceof Error ? err.name : 'unknown' }));
}
