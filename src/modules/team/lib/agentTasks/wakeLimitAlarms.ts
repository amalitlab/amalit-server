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
 * Record that `workerIds` each had a due, non-stop wake held by the cadence floor at `now`, and raise the ceiling alarm for
 * every worker whose episode has now been sustained for the App's `wakeCeilingAlarmSeconds`. Returns the ids of the alarms
 * this call raised. A worker's failure is thrown after the others are tried, so the caller sees it.
 */
export async function recordCeilingHolds(db: PrismaClient, appId: string, workerIds: string[], now: Date, floorMs: number): Promise<string[]> {
  const nowNaive = toNaiveUtc(now);
  const quietMs = quietWindowMs(floorMs);
  // An open episode with two full floor-length windows since its last skip is over, ended at THIS pass's time (the durable
  // ordering fact: no observation older than it can later start or extend anything). Judged for every worker of the App, so a
  // worker no longer held is closed by the next pass for anyone (restart recovery too). Each worker is closed in its own short
  // transaction under its advisory lock, in id order, taking the lock BLOCKING: a worker whose hold is in flight is waited for,
  // never skipped, because a skipped worker would leave no watermark and its delayed holds could later backdate an alarm
  // (#6526 Beckett P2), and that includes a worker whose first episode is not yet committed. One lock at a time, in a fixed order, so concurrent sweeps and holds cannot deadlock.
  let failure: unknown = null;
  try {
    // EVERY live worker of the App, not only those with an open episode: a worker whose FIRST hold is in flight has no committed
    // episode to select yet, and a sweep that did not wait for it would leave no watermark (#6526 Beckett/Dara P2).
    const stale = await db.$queryRaw<{ workerId: string }[]>`
      SELECT id AS "workerId" FROM workers WHERE app_id = ${appId} AND retired_at IS NULL ORDER BY id`;
    for (const { workerId } of stale) {
      try {
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wake-ceiling:' + workerId}))`;
          await tx.$executeRaw`
            UPDATE wake_ceiling_episodes SET ended_at = ${nowNaive}::timestamp
            WHERE worker_id = ${workerId} AND ended_at IS NULL
              AND last_held_at + (${quietMs}::double precision * interval '1 millisecond') < ${nowNaive}::timestamp`;
        }, { timeout: 30_000, maxWait: 10_000 });
      } catch (err) {
        failure ??= err;
      }
    }
  } catch (err) {
    // The sweep is housekeeping: holdOne ends its own worker's stale episode, so a failure here never costs a worker its pass.
    failure = err;
  }
  const raised: string[] = [];
  for (const workerId of [...new Set(workerIds)].sort()) {
    try {
      const id = await holdOne(db, appId, workerId, now, floorMs);
      if (id) raised.push(id);
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure) throw failure;
  return raised;
}

async function holdOne(db: PrismaClient, appId: string, workerId: string, now: Date, floorMs: number): Promise<string | null> {
  const nowNaive = toNaiveUtc(now);
  const quietMs = quietWindowMs(floorMs);
  // The observation is committed on its own, so a failed alarm write below never rolls the hold back: the next pass sees the
  // same continuous run and retries the raise (an episode is never lost to a failed event insert).
  const held = await db.$transaction(async (tx): Promise<boolean> => {
    if (!(await liveApp(tx, appId))) return false;
    const w = await tx.worker.findFirst({ where: { id: workerId, appId, retiredAt: null }, select: { id: true } });
    if (!w) return false;
    // One pass at a time per worker: two passes cannot both find "no open episode" and then stitch their separate runs into one.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wake-ceiling:' + workerId}))`;
    // #6671 — the cutoff: an observation older than one quiet window before the DATABASE clock records nothing. An empty sweep
    // that found no episode leaves no ordering fact, so a first observation delayed past the quiet window between its clock
    // read and this lock could otherwise start and extend an episode dated before that sweep and raise a backdated alarm. Read
    // HERE, after every wait above, with `clock_timestamp()` (`now()` is the transaction's start, before the waits), on the
    // database's clock so a skewed app host cannot move it. Bounds backdating to one quiet window (Ada's ruling A, chat #204450);
    // a dropped observation is re-observed by the next pass. No watermark: that option stays closed until the ordering is shown live.
    // Read in the SAME statement as the watermark below, so the hold costs no extra database operation (#7101 budget).
    // A durable per-worker watermark: an observation not newer than a CLOSED episode's end (its last skip plus the quiet window) is a late pass that arrived after
    // a newer run closed; it must not resurrect or re-open history, so it records nothing.
    const [closed] = await tx.$queryRaw<{ last: Date | null; stale: boolean }[]>`
      SELECT max(ended_at) AS last,
             ${nowNaive}::timestamp < ((clock_timestamp() AT TIME ZONE 'UTC') - (${quietMs}::double precision * interval '1 millisecond')) AS stale
      FROM wake_ceiling_episodes WHERE worker_id = ${workerId} AND ended_at IS NOT NULL`;
    if (closed?.stale !== false) return false;
    if (closed?.last && closed.last.getTime() > now.getTime()) return false;
    // Ended here too, under this worker's own row, so a concurrent pass cannot extend an episode this one found over.
    await tx.$executeRaw`
      UPDATE wake_ceiling_episodes SET ended_at = ${nowNaive}::timestamp
      WHERE worker_id = ${workerId} AND ended_at IS NULL
        AND last_held_at + (${quietMs}::double precision * interval '1 millisecond') < ${nowNaive}::timestamp`;
    // The partial unique index decides a race between two passes: the loser's insert becomes the update. A late pass (its
    // `now` older than the episode) never moves `held_since` back: only `last_held_at` moves, and only forward.
    await tx.$executeRaw`
      INSERT INTO wake_ceiling_episodes (id, app_id, worker_id, held_since, last_held_at)
      VALUES (${generateId()}, ${appId}, ${workerId}, ${nowNaive}::timestamp, ${nowNaive}::timestamp)
      ON CONFLICT (worker_id) WHERE ended_at IS NULL
      DO UPDATE SET last_held_at = GREATEST(wake_ceiling_episodes.last_held_at, EXCLUDED.last_held_at)`;
    return true;
  }, { timeout: 30_000, maxWait: 10_000 });
  if (!held) return null;
  try {
    return await raiseCeiling(db, appId, workerId, now, floorMs);
  } catch (err) {
    // A raise that lost a race (another pass, or an account merge naming a chain member) aborts as a serialization failure:
    // the hold is already committed, so the next pass judges the episode again.
    if (isSerializationFailure(err)) return null;
    throw err;
  }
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
    if (heldMs < app.wakeCeilingAlarmSeconds * 1000 || heldMs <= floorMs) return null;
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
