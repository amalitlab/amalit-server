/**
 * #5900 — the alarms for the two emergency brakes on wakes (Holger, 2026-12-02, team chat #168174; rulings QBO/QBP/QBQ,
 * 2026-12-06): hitting the wake-rate ceiling (cor:agt:080:13) or the daily wake budget (cor:agt:080:15) raises an ordinary
 * alarm, open until acknowledged, on the seam the post-limit and saturation alarms already use (an `agent_team_events`
 * row, a chain, `agent_team_alarm_schedule`).
 *
 * CEILING (`alarm.wake-ceiling`, follows the post-limit route): a "hit" is a SUSTAINED run, not a single batched wait. Each
 * skip of a due, non-stop wake by the cadence floor calls {@link recordCeilingHolds}; it upserts the worker's one open
 * `wake_ceiling_episodes` row, and once the row's `last_held_at - held_since` reaches the App's `wakeCeilingAlarmSeconds`
 * the alarm is raised ONCE for the episode (once per episode, QBQ). A full floor-length window with no skip ends the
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
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { darkAlarmChain } from '../../../proj/lib/agentTasks/alarmChain.js';
import { WAKE_BUDGET_EVENT_TYPE, WAKE_CEILING_EVENT_TYPE, type AlarmChain } from '../../../proj/lib/agentTasks/events.js';

const partyJson = (p: AlarmChain[number]): Prisma.InputJsonObject =>
  p.workerId ? { workerId: p.workerId } : { userId: p.userId as string, ...(p.via ? { via: p.via } : {}) };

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
  // An open episode with a full floor-length window since its last skip is over, ended at that window's close. Judged for
  // every worker of the App, so a worker no longer held is closed by the next pass for anyone (restart recovery too).
  await db.$executeRaw`
    UPDATE wake_ceiling_episodes SET ended_at = last_held_at + (${floorMs}::double precision * interval '1 millisecond')
    WHERE app_id = ${appId} AND ended_at IS NULL
      AND last_held_at + (${floorMs}::double precision * interval '1 millisecond') < ${nowNaive}::timestamp`;
  const raised: string[] = [];
  let failure: unknown = null;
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
  return db.$transaction(async (tx): Promise<string | null> => {
    if (!(await liveApp(tx, appId))) return null;
    const w = await tx.worker.findFirst({ where: { id: workerId, appId, retiredAt: null }, select: { id: true } });
    if (!w) return null;
    // Ended here too, under this worker's own row, so a concurrent pass cannot extend an episode this one found over.
    await tx.$executeRaw`
      UPDATE wake_ceiling_episodes SET ended_at = last_held_at + (${floorMs}::double precision * interval '1 millisecond')
      WHERE worker_id = ${workerId} AND ended_at IS NULL
        AND last_held_at + (${floorMs}::double precision * interval '1 millisecond') < ${nowNaive}::timestamp`;
    // The partial unique index decides a race between two passes: the loser's insert becomes the update.
    await tx.$executeRaw`
      INSERT INTO wake_ceiling_episodes (id, app_id, worker_id, held_since, last_held_at)
      VALUES (${generateId()}, ${appId}, ${workerId}, ${nowNaive}::timestamp, ${nowNaive}::timestamp)
      ON CONFLICT (worker_id) WHERE ended_at IS NULL
      DO UPDATE SET last_held_at = GREATEST(wake_ceiling_episodes.last_held_at, EXCLUDED.last_held_at),
                    held_since = LEAST(wake_ceiling_episodes.held_since, EXCLUDED.held_since)`;
    // Lock the episode row FIRST, then judge it (a competing pass that raised the alarm has committed or is waited for).
    const [ep] = await tx.$queryRaw<{ id: string; heldSince: Date; lastHeldAt: Date; alarmedAt: Date | null }[]>`
      SELECT id, held_since AS "heldSince", last_held_at AS "lastHeldAt", alarmed_at AS "alarmedAt"
      FROM wake_ceiling_episodes WHERE worker_id = ${workerId} AND ended_at IS NULL FOR UPDATE`;
    if (!ep || ep.alarmedAt) return null;
    const app = await tx.app.findUniqueOrThrow({
      where: { id: appId },
      select: { id: true, organizationId: true, ownerUserId: true, wakeCeilingAlarmSeconds: true, deliveryDarkAlarmWindowSeconds: true },
    });
    const heldMs = ep.lastHeldAt.getTime() - ep.heldSince.getTime();
    if (heldMs < app.wakeCeilingAlarmSeconds * 1000) return null;
    const chain = await darkAlarmChain(tx, app, workerId);
    const eventId = generateId();
    // Numbers only: never a worker's channel, ticker or message.
    const payload: Prisma.InputJsonObject = { heldSeconds: Math.floor(heldMs / 1000), ceilingSeconds: app.wakeCeilingAlarmSeconds, floorSeconds: Math.round(floorMs / 1000) };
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
    // SERIALIZABLE-equivalent safety for the manager chain: the chain names sealed manager users and `mergeUsers` refuses to
    // merge an account named in an open alarm, which holds its own lock; READ COMMITTED is enough for the episode itself.
  }, { timeout: 30_000, maxWait: 10_000 });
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

/** Log a failed raise: ids and the error's name only (never its message, which can carry SQL). */
export function logWakeAlarmFailure(kind: 'ceiling' | 'budget', appId: string, err: unknown): void {
  console.error(JSON.stringify({ event: `wake_${kind}_alarm.failed`, appId, error: err instanceof Error ? err.name : 'unknown' }));
}
